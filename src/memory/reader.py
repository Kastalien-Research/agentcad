"""Authorized windows. Structured reads remain available without the SQL worker."""

import base64
from contextlib import contextmanager
import fcntl
import os
import re
import signal
import subprocess
import sys

from actions import project_actions
from common import (
    BASE,
    Fault,
    array,
    decode,
    digest,
    encode,
    fields,
    ident,
    integer,
    label,
    mac,
    operation,
    require,
    uid,
)
from storage import PAGE, body, eid_of, lookup, ref

TABLES = {
    "sessions": "session_ref actor_ref host run_ref started closed coverage",
    "turns": "session_ref turn_ref first_ordinal last_ordinal status",
    "events": "ref session_ref turn_ref step_ref action_ref call_ref ordinal observed_at kind "
    "provenance fidelity scope_ref run_ref text",
    "links": "source relation target",
    "claims": "ref subject predicate object status scope_ref expires",
    "coverage": "session_ref kind interval_ref state reason",
    "actions": "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
    "action_sources": "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator "
    "property relation result",
    "module_links": "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
}
FILTERS = "session actor task run kinds after before selection"
PAGING = "limit cursor"
WINDOW = 2000


def lease(b, metadata):
    token = uid()
    deadline = min(b.now + 60000, b.valid_until, b.grant["expires"])
    data = {
        **metadata,
        "incarnation": b.vault["incarnation"],
        "policy": b.identity["epoch"],
        "retention": b.vault["generation"],
        "context": b.session["context"],
    }
    b.sql("DELETE FROM leases WHERE expires<=?", b.now)
    b.sql(
        "INSERT INTO leases VALUES(?,?,?,?,?)", token, b.grant["id"], b.vault["id"], deadline, encode(data)
    )
    return token


def restore_view(b, token, kind):
    require(isinstance(token, str), "STALE_VIEW")
    row = require(
        b.row(
            "SELECT * FROM leases WHERE id=? AND binding=? AND vault=? AND expires>?",
            token,
            b.grant["id"],
            b.vault["id"],
            b.now,
        ),
        "STALE_VIEW",
    )
    data = decode(row["metadata"])
    require(
        data["kind"] == kind
        and data["incarnation"] == b.vault["incarnation"]
        and data["policy"] == b.identity["epoch"]
        and data["retention"] == b.vault["generation"]
        and data["context"] == b.session["context"],
        "STALE_VIEW",
    )
    b.valid_until = min(b.valid_until, row["expires"])
    return data


def window(b, p):
    key = mac(b.key, [b.op, {k: v for k, v in p.items() if k != "cursor"}])
    offset = 0
    if p.get("cursor") is not None:
        data = restore_view(b, p["cursor"], "cursor")
        require(data["key"] == key and b.view in (None, data["view"]), "STALE_VIEW")
        offset, b.view = data["offset"], data["view"]
    if b.view is None:
        cut = b.one("SELECT COALESCE(max(seq),0) AS cut FROM archive.events")["cut"]
        b.view = lease(b, {"kind": "view", "cut": cut, "time": b.now})
    current = restore_view(b, b.view, "view")
    selection = None
    if p.get("selection") is not None:
        selection = restore_view(b, p["selection"], "selection")
        current["cut"] = min(current["cut"], selection["cut"])
    return {
        "offset": offset,
        "cut": current["cut"],
        "time": current["time"],
        "key": key,
        "selection": set(selection["ids"]) if selection else None,
    }


def page(b, p, rows, win, **extra):
    offset, size = win["offset"], integer(p.get("limit", 8), 1, 50)
    more = len(rows) > offset + size
    result = {
        "items": rows[offset : offset + size],
        "view": b.view,
        "asOf": win["time"],
        "truncated": more,
        "coverage": "admitted window only",
        **extra,
    }
    if more:
        result["next"] = lease(
            b, {"kind": "cursor", "key": win["key"], "view": b.view, "offset": offset + size}
        )
    return result


def events(b, p, win):
    where, params = ["e.seq<=?", "e.expires>?"], [win["cut"], b.now]
    for k, condition in (
        ("session", "e.sid=?"),
        ("actor", "s.actor=?"),
        ("task", "json_extract(s.scope,'$.task')=?"),
        ("run", "json_extract(s.scope,'$.run')=?"),
        ("after", "e.observed>=?"),
        ("before", "e.observed<?"),
    ):
        if k in p:
            where.append(condition)
            params.append(integer(p[k]) if k in ("after", "before") else ident(p[k]))
    if "kinds" in p:
        kinds = array(p["kinds"])
        where.append("e.kind IN (SELECT value FROM json_each(?))")
        params.append(encode(kinds))
    if win["selection"] is not None:
        where.append("e.eid IN (SELECT value FROM json_each(?))")
        params.append(encode(sorted(win["selection"])))
    rows = b.rows(
        f"""SELECT e.*, s.actor,s.host,s.scope,s.parent,s.opened FROM archive.events e
                   JOIN archive.streams s ON s.sid=e.sid WHERE {' AND '.join(where)}
                   ORDER BY e.seq LIMIT {WINDOW + 1}""",
        *params,
    )
    require(len(rows) <= WINDOW, "LIMIT")
    return rows


def describe_event(b, row):
    return {
        "ref": ref(b, row["eid"]),
        "session_ref": row["sid"],
        "turn_ref": row["turn"],
        "step_ref": row["step"],
        "call_ref": row["call"],
        "action_ref": row["action"],
        "kind": row["kind"],
        "fidelity": row["fidelity"],
        "provenance": row["role"],
        "observed_at": row["observed"],
        "context": row["context"],
        "length": row["size"],
    }


def snippet(b, row, terms=()):
    if row["hash"] is None or "binary" in row["fidelity"]:
        return {"range": None, "text": None}
    data = body(b, row)
    text = data.decode()
    found = [m.start() for word in terms if (m := re.search(re.escape(word), text, re.I))]
    start = max(0, min(found, default=0) - 32)
    lo = len(text[:start].encode())
    excerpt = data[lo : lo + 256].decode("utf8", "ignore")
    return {"range": [lo, lo + len(excerpt.encode())], "text": excerpt}


@operation("read", "read", "ref", "lo hi encoding", feature="read", archive=True, mutation=False)
def read(b, p):
    lo = integer(p.get("lo", 0))
    if "hi" in p:
        hi = integer(p["hi"], lo)
        require(hi - lo <= PAGE, "LIMIT")
    encoding = p.get("encoding", "base64")
    require(encoding in {"base64", "text"})
    row = lookup(b, p["ref"])
    if b.view is not None:
        require(row["seq"] <= restore_view(b, b.view, "view")["cut"], "UNAVAILABLE")
    raw = body(b, row)
    hi = p.get("hi", min(lo + PAGE, len(raw)))
    require(lo <= hi <= len(raw))
    part = raw[lo:hi]
    if encoding == "text":
        try:
            text = part.decode()
            if subprocess.run(
                ["node", str(BASE / "boundary.mjs"), str(lo), str(hi)],
                input=raw,
                timeout=1.5,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env={"PATH": os.environ["PATH"]},
            ).returncode:
                raise Fault("BYTE_BOUNDARY")
        except UnicodeDecodeError as exc:
            raise Fault("BYTE_BOUNDARY") from exc
    else:
        text = base64.b64encode(part).decode()
    item = {
        **describe_event(b, row),
        "range": [lo, hi],
        "digest": row["hash"],
        "sliceDigest": digest(part),
        "data": text,
        "encoding": encoding,
        "meta": decode(row["meta"]),
    }
    origin = b.one("SELECT actor,host,scope FROM archive.streams WHERE sid=?", row["sid"])
    item.update(actor=origin["actor"], host=origin["host"], scope=decode(origin["scope"]))
    return {
        "items": [item],
        "truncated": hi < len(raw),
        "nextByte": hi if hi < len(raw) else None,
        "view": b.view,
    }


def summary(b, rows):
    sessions, turns, coverage = {}, {}, []
    ordinals = {}
    for event in rows:
        session, turn = event["sid"], event["turn"]
        details = decode(event["scope"])
        item = sessions.setdefault(
            session,
            {
                "session_ref": session,
                "actor_ref": event["actor"],
                "host": event["host"],
                "run_ref": details.get("run"),
                "task": details.get("task"),
                "child": bool(event["parent"]),
                "started": event["opened"],
                "closed": None,
                "coverage": "open",
            },
        )
        kind = event["kind"]
        if kind == "end":
            item["closed"] = event["admitted"]
            if item["coverage"] == "open":
                item["coverage"] = "ended"
        if kind in {"gap", "aborted"}:
            item["coverage"] = "partial"
            coverage.append(
                {
                    "session_ref": session,
                    "kind": kind,
                    "interval_ref": ref(b, event["eid"]),
                    "state": "partial",
                    "reason": decode(event["meta"]).get("reason", "interrupted"),
                }
            )
        ordinal = ordinals[session] = ordinals.get(session, 0) + 1
        event["ordinal"] = ordinal
        if turn:
            key = (session, turn)
            group = turns.setdefault(
                key,
                {
                    "session_ref": session,
                    "turn_ref": turn,
                    "first_ordinal": ordinal,
                    "status": "observed",
                    "members": [],
                    "pending": set(),
                },
            )
            group["last_ordinal"] = ordinal
            group["members"].append(describe_event(b, event))
            if kind in {"proposal", "dispatch"}:
                group["pending"].add(event["action"] or event["call"])
            if kind in {"test_result", "tool_error", "result", "denied", "effect"}:
                group["pending"].discard(event["action"] or event["call"])
            if kind in {"gap", "timeout", "aborted"} or event["fidelity"] in {
                "partial",
                "redacted",
                "partial_binary",
            }:
                group["status"] = "partial"
    for group in turns.values():
        if group.pop("pending"):
            group["status"] = "incomplete"
    return list(sessions.values()), list(turns.values()), coverage


@operation(
    "sessions", "read", optional=FILTERS + " " + PAGING, feature="read", archive=True, mutation=False
)
def sessions(b, p):
    win = window(b, p)
    rows = events(b, p, win)
    items, _, _ = summary(b, rows)
    present = {s["session_ref"] for s in items}
    if not set(p) & {"kinds", "selection", "after", "before", "run", "task"}:
        for stream in b.rows(
            "SELECT * FROM archive.streams WHERE opened<=? ORDER BY opened,sid", win["time"]
        ):
            if (
                stream["sid"] not in present
                and p.get("actor", stream["actor"]) == stream["actor"]
                and (p.get("session", stream["sid"]) == stream["sid"])
            ):
                items.append(
                    {
                        "session_ref": stream["sid"],
                        "actor_ref": stream["actor"],
                        "host": stream["host"],
                        "started": stream["opened"],
                        "coverage": "empty or unavailable",
                    }
                )
    return page(b, p, items, win, warnings=["Roster outside this enrolled audience is unknown."])


@operation(
    "turns",
    "read",
    "session",
    "first last verbatim " + PAGING,
    feature="read",
    archive=True,
    mutation=False,
)
def turns(b, p):
    win = window(b, p)
    rows = events(b, p, win)
    _, groups, _ = summary(b, rows)
    first = integer(p.get("first", 1), 1)
    last = integer(p.get("last", WINDOW), first)
    result = page(b, p, groups[first - 1 : last], win)
    if p.get("verbatim"):
        remaining = PAGE
        for group in result["items"]:
            for item in group["members"]:
                if item["length"] is None or item["length"] > remaining:
                    group["status"] = "partial"
                    continue
                raw = body(b, lookup(b, item["ref"]))
                remaining -= len(raw)
                item["base64"] = base64.b64encode(raw).decode()
    return result


@operation(
    "coverage", "read", optional=FILTERS + " " + PAGING, feature="read", archive=True, mutation=False
)
def coverage(b, p):
    win = window(b, p)
    rows = events(b, p, win)
    session_rows, turns, intervals = summary(b, rows)
    actions, _, _ = project_actions(b, rows)
    return page(
        b,
        p,
        session_rows,
        win,
        gaps=intervals[:50],
        incompleteTurns=sum(t["status"] != "observed" for t in turns),
        missingGrounding=sum(
            bool(a["proposal_ref"]) and a["grounding_status"] == "unreported" for a in actions
        ),
        coverage="partial" if intervals else "open",
    )


def literal(terms):
    terms = array(terms, lambda s: label(s, 128), 12)
    require(terms)
    return " AND ".join('"' + term.replace('"', '""') + '"' for term in terms)


def rank(b, rows, terms, limit=64):
    by_seq = {row["seq"]: row for row in rows}
    expr = literal(terms)
    if not by_seq:
        return []
    # A materialized FTS corpus restricted to this exact cut makes scores and
    # tie breaks stable while unrelated writes arrive between pages.
    import sqlite3

    index = sqlite3.connect(":memory:")
    try:
        index.execute(
            "CREATE VIRTUAL TABLE subset USING fts5(body, tokenize='unicode61 remove_diacritics 0')"
        )
        size = 0
        for seq, row in by_seq.items():
            if row["hash"] is None or "binary" in row["fidelity"]:
                continue
            size += row["size"]
            require(size <= 16 * 1024 * 1024, "LIMIT")
            data = b.one("SELECT body FROM archive.search WHERE rowid=?", seq)["body"]
            require(digest(data.encode()) == row["hash"], "INCOMPLETE")
            index.execute("INSERT INTO subset(rowid,body) VALUES(?,?)", (seq, data))
        hits = index.execute(
            "SELECT rowid,bm25(subset) FROM subset WHERE subset MATCH ?", (expr,)
        ).fetchall()
        hits.sort(key=lambda item: (item[1], by_seq[item[0]]["eid"]))
        return [(by_seq[seq], score) for seq, score in hits[:limit]]
    finally:
        index.close()


@operation("search", "read", "terms", FILTERS + " " + PAGING, feature="read", archive=True, mutation=False)
def search(b, p):
    win = window(b, p)
    rows = events(b, p, win)
    hits = rank(b, rows, p["terms"], WINDOW)
    answer = page(b, p, hits, win)
    answer["items"] = [
        {
            **describe_event(b, row),
            **snippet(b, row, p["terms"]),
            "score": score,
            "scope": decode(row["scope"]),
        }
        for row, score in answer["items"]
    ]
    return answer


@operation("select", "read", optional=FILTERS + " " + PAGING, feature="read", archive=True, mutation=False)
def select(b, p):
    win = window(b, p)
    rows = events(b, p, win)
    selection = lease(b, {"kind": "selection", "cut": win["cut"], "ids": [r["eid"] for r in rows]})
    return page(b, p, [describe_event(b, r) for r in rows], win, selection=selection)


def relation_rows(b, rows):
    available = {r["eid"] for r in rows}
    return [
        {"source": ref(b, e["source"]), "relation": e["relation"], "target": ref(b, e["target"])}
        for e in b.rows("SELECT * FROM archive.links ORDER BY source,relation,target")
        if e["source"] in available and e["target"] in available
    ]


@operation(
    "neighbors",
    "read",
    "ref",
    "relations direction " + PAGING,
    feature="read",
    archive=True,
    mutation=False,
)
def neighbors(b, p):
    win = window(b, p)
    current = lookup(b, p["ref"])
    require(current["seq"] <= win["cut"], "UNAVAILABLE")
    directions = {"out": ["source"], "in": ["target"], "both": ["source", "target"]}
    keys = directions.get(p.get("direction", "both"))
    require(keys)
    relations = array(p.get("relations", []))
    rows = events(b, {}, win)
    links = [
        e
        for e in relation_rows(b, rows)
        if any(e[k] == p["ref"] for k in keys) and (not relations or e["relation"] in relations)
    ]
    if not relations or "adjacent" in relations:
        stream = [ref(b, e["eid"]) for e in rows if e["sid"] == current["sid"]]
        idx = stream.index(p["ref"])
        for pos in [idx - 1, idx + 1]:
            if 0 <= pos < len(stream):
                links.append({"relation": "adjacent", "source": p["ref"], "target": stream[pos]})
    return page(b, p, links, win)


@operation(
    "sources",
    "read",
    optional="module resource relation revision " + FILTERS + " " + PAGING,
    feature="read",
    archive=True,
    mutation=False,
)
def sources(b, p):
    require("module" in p or "resource" in p)
    win = window(b, p)
    _, links, curated = project_actions(b, events(b, p, win))
    found = []
    for row in links + curated:
        if all(
            row[key] == p[field]
            for field, key in (
                ("relation", "relation"),
                ("revision", "revision_ref"),
                ("resource", "resource_ref"),
                ("module", "module_ref"),
            )
            if field in p
        ):
            found.append({**row, "resolution": "declared, unverified"})
    return page(b, p, sorted(found, key=lambda r: r["row_ref"]), win)


@operation("describe", "read", optional="table", feature="read", archive=True, mutation=False)
def describe(b, p):
    names = [p["table"]] if "table" in p else TABLES
    require(all(name in TABLES for name in names))
    return {
        "items": [{"name": k, "columns": TABLES[k].split()} for k in names],
        "examples": [
            "SELECT kind, count(*) AS n FROM events GROUP BY kind ORDER BY kind LIMIT 25",
            "SELECT ref, kind FROM events WHERE session_ref = ? ORDER BY ordinal LIMIT 25",
        ],
        "warnings": [
            "Times are Unix milliseconds. Ordinals use only this permitted window. Text is an excerpt."
        ],
    }


def materialize(b, rows):
    sessions, turns, coverage = summary(b, rows)
    actions, sources, curated = project_actions(b, rows)
    facts = []
    for e in rows:
        scope = decode(e["scope"])
        facts.append(
            {
                **describe_event(b, e),
                **snippet(b, e),
                "ordinal": e["ordinal"],
                "scope_ref": scope.get("task"),
                "run_ref": scope.get("run"),
            }
        )
    claims = []
    if "state" in b.features:
        from beliefs import derive

        claims = derive(b, rows)
    return {
        "sessions": sessions,
        "turns": turns,
        "events": facts,
        "links": relation_rows(b, rows),
        "actions": actions,
        "action_sources": sources,
        "coverage": coverage,
        "module_links": curated,
        "claims": claims,
    }


@contextmanager
def worker_ticket(b, name, maximum):
    # Cooperating local brokers share the same finite slot count across
    # processes. A dead broker automatically releases its advisory lock.
    for i in range(maximum):
        path = b.root / ("sql." + name + "." + str(i))
        with path.open("a") as slot:
            try:
                fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            yield
            return
    raise Fault("BUSY")


@operation("query", "read", "sql", "args " + FILTERS, feature="sql", archive=True, mutation=False)
def query(b, p):
    require("read" in b.features, "UNSUPPORTED")
    with worker_ticket(b, mac(b.key, b.actor)[:24], 2), worker_ticket(b, "global", 8):
        return run_query(b, p)


def run_query(b, p):
    win = window(b, p)
    require(isinstance(p["sql"], str) and len(p["sql"].encode()) <= 4096, "QUERY_REJECTED")
    args = p.get("args", [])
    require(
        isinstance(args, list)
        and len(args) <= 32
        and all(type(x) in (str, int, float, type(None)) for x in args),
        "QUERY_REJECTED",
    )
    rows = events(b, p, win)
    values = materialize(b, rows)
    tables = {}
    for name, spec in TABLES.items():
        columns = spec.split()
        tables[name] = {"columns": columns, "rows": [[r.get(c) for c in columns] for r in values[name]]}
    payload = encode({"tables": tables, "args": args, "query": p["sql"]}).encode()
    require(len(payload) <= 4194304, "LIMIT")
    try:
        result = subprocess.run(
            [sys.executable, "-ISB", str(BASE / "query_worker.py")],
            input=payload,
            env={},
            cwd="/",
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=0.5,
            close_fds=True,
        )
        # ITIMER_PROF terminates the child on its CPU deadline, before the wall timer.
        require(result.returncode != -signal.SIGPROF, "BUSY")
        require(result.returncode == 0, "QUERY_REJECTED")
        return {
            "items": decode(result.stdout),
            "view": b.view,
            "coverage": "admitted window only",
            "stop": "complete",
            "asOf": win["time"],
        }
    except subprocess.TimeoutExpired:
        raise Fault("BUSY") from None
    except (ValueError, subprocess.SubprocessError, OSError) as exc:
        raise Fault("QUERY_REJECTED") from exc
