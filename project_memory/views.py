"""A bounded single-audience cut. All projections can be replaced from admitted rows."""

import base64
import json
import subprocess
import sys
import tempfile
from collections import defaultdict
from pathlib import Path

from .graphemes import exact_text, previews
from .query_worker import CPU_TIMEOUT, REJECTED, STEP_LIMIT
from .validation import CHUNK, Fault, bounded, canonical, digest, fields, ident, integer, require


def exact(v, p):
    fields(p, "ref", "lo hi encoding")
    lo = integer(p.get("lo", 0))
    hi = integer(p.get("hi", lo + CHUNK), lo, lo + CHUNK)
    encoding = p.get("encoding", "base64")
    require(encoding in {"base64", "text"})
    row = v.get(p["ref"])
    body = v.bytes(row)
    if "hi" not in p:
        hi = min(hi, len(body))
    require(lo <= hi <= len(body))
    span = body[lo:hi]
    value = exact_text(body, lo, hi) if encoding == "text" else base64.b64encode(span).decode()
    links = [dict(r) for r in v.sql("SELECT relation,target FROM #edges WHERE source=?", row["ref"])]
    return {
        "ref": row["ref"],
        "range": [lo, hi],
        "nbytes": len(body),
        "encoding": encoding,
        "value": value,
        "digest": row["checksum"],
        "rangeDigest": digest(span),
        "fidelity": row["fidelity"],
        "observedAt": row["observed"],
        "scope": row["scope"],
        "provenance": row["provenance"],
        "links": links,
        "more": hi < len(body),
    }


def terms_query(terms):
    words = bounded(terms, 12, 1)
    for word in words:
        require(isinstance(word, str) and 1 <= len(word) <= 64 and any(c.isalnum() for c in word))
    return " OR ".join('"' + w.replace('"', '""') + '"' for w in words)


def search(v, p, cap=2000):
    query = terms_query(p["terms"])
    where = ["docs MATCH ?"]
    args = [query]
    for key, column in [
        ("session", "r.sid"),
        ("scope", "e.scope"),
        ("run", "s.run"),
        ("task", "s.task"),
        ("actor", "s.actor"),
    ]:
        if key in p:
            where.append(column + "=?")
            args.append(ident(p[key]))
    for key, op in [("after", ">="), ("before", "<")]:
        if key in p:
            where.append("e.observed" + op + "?")
            args.append(integer(p[key]))
    if "kinds" in p:
        kinds = [ident(k) for k in bounded(p["kinds"], 24, 1)]
        where.append("e.kind IN (" + ",".join("?" for _ in kinds) + ")")
        args.extend(kinds)
    if p.get("selected") is not None:
        selected = p["selected"]
        if not selected:
            return []
        where.append("e.ref IN (" + ",".join("?" for _ in selected) + ")")
        args.extend(selected)
    rows = v.sql(
        """SELECT e.*,r.sid,s.run,s.actor,s.task,bm25(docs) AS rank
                  FROM #docs JOIN #events e ON e.id=docs.rowid JOIN #receipts r USING(id)
                  JOIN #streams s USING(sid) WHERE """
        + " AND ".join(where)
        + " ORDER BY rank,e.ref LIMIT ?",
        *args,
        cap,
    )

    def candidates():
        for row in rows:
            # An exact match can straddle any two chunks. A Unicode token match
            # with no literal byte match gets an explicitly labelled prefix.
            raw = v.bytes(row)
            folded = raw.lower()
            match = min(
                (at for term in p["terms"] if (at := folded.find(term.encode().lower())) >= 0), default=-1
            )
            yield (row, match), raw, max(0, match - 80)

    hits = []
    for (row, match), start, end, snippet in previews(candidates(), 256):
        hits.append(
            {
                "ref": row["ref"],
                "range": [start, end],
                "snippet": snippet,
                "literalMatch": start <= match < end,
                "kind": row["kind"],
                "session": row["sid"],
                "turn": row["turn"],
                "actor": row["actor"],
                "scope": row["scope"],
                "run": row["run"],
                "task": row["task"],
                "observedAt": row["observed"],
                "provenance": row["provenance"],
                "fidelity": row["fidelity"],
                "rank": row["rank"],
            }
        )
    return hits


def neighbors(v, p):
    fields(p, "ref", "direction relations depth limit cursor")
    root = v.get(p["ref"])["ref"]
    direction = p.get("direction", "both")
    require(direction in {"both", "forward", "reverse"})
    relations = set(ident(r) for r in bounded(p.get("relations", [])))
    queue, seen, result = [(root, 0)], {root}, []
    depth = integer(p.get("depth", 1), 1, 2)
    for ref, level in queue:
        if level >= depth:
            break
        for side, other in (("source", "target"), ("target", "source")):
            if (direction == "reverse" and side == "source") or (direction == "forward" and side == "target"):
                continue
            for e in v.sql(f"SELECT * FROM #edges WHERE {side}=? ORDER BY relation,{other}", ref):
                if relations and e["relation"] not in relations:
                    continue
                if e[other] not in seen:
                    result.append({**dict(e), "distance": level + 1})
                    seen.add(e[other])
                    queue.append((e[other], level + 1))
                if len(result) >= 65:
                    return result
    return result


def stream_rows(v, p):
    where, params = [], []
    for k, col in (("session", "sid"), ("actor", "actor"), ("task", "task"), ("run", "run")):
        if k in p:
            where.append(col + "=?")
            params.append(ident(p[k]))
    for k, op in (("after", ">="), ("before", "<")):
        if k in p:
            where.append("started" + op + "?")
            params.append(integer(p[k]))
    where_sql = " WHERE " + " AND ".join(where) if where else ""
    rows = v.sql("SELECT * FROM #streams" + where_sql + " ORDER BY started,sid LIMIT 2001", *params)
    out = []
    for row in rows:
        out.append(
            {
                "session_ref": row["sid"],
                "actor_ref": row["actor"],
                "host": row["host"],
                "run_ref": row["run"],
                "task_ref": row["task"],
                "started": row["started"],
                "closed": row["closed"],
                "child": bool(row["child"]),
                "capability": row["capability"],
                "coverage": "partial" if row["limited"] else "closed" if row["closed"] else "open",
                "snapshot": row["snapshot"],
            }
        )
    return out


def turn_page(v, p, limit, continuation):
    """Page whole turns in first-appearance order within an immutable receipt cut."""
    sid = ident(p["session"])
    start, end = integer(p.get("from", 1), 1), integer(p.get("to", 2**53 - 1), 1)
    require(start <= end and type(p.get("verbatim", False)) is bool)
    if continuation is None:
        cut = v.sql("SELECT max(pos) FROM #receipts WHERE sid=?", sid).fetchone()[0]
    else:
        start, cut = continuation

    # Count the complete membership of each selected turn, including late
    # members. One lookahead key establishes whether a continuation exists.
    width = min(limit, end - start + 1)
    groups = v.sql(
        """SELECT e.turn,count(*) AS members FROM #receipts r JOIN #events e USING(id)
           WHERE r.sid=? AND r.pos<=? GROUP BY e.turn ORDER BY min(r.pos) LIMIT ? OFFSET ?""",
        sid,
        cut,
        width + int(start + width <= end),
        start - 1,
    ).fetchall()
    if not groups:
        return [], None
    page = groups[:width]
    require(sum(group["members"] for group in page) <= 2000, "LIMIT")
    following = (start + width, cut) if len(groups) > width else None

    # Ordinals count admitted events, even across gaps. A call can finish in
    # a different turn in this cut. Only hydrate members on the chosen page.
    rows = v.sql(
        """WITH ordered AS (
               SELECT e.id,e.turn,row_number() OVER (ORDER BY r.pos) AS ordinal,
                      max(e.kind IN ('result','test_result','error','denial'))
                          OVER (PARTITION BY e.call) AS complete
               FROM #receipts r JOIN #events e USING(id) WHERE r.sid=? AND r.pos<=?
           )
           SELECT o.ordinal,o.complete,e.id,e.turn,e.ref,e.step,e.action,e.call,e.kind,e.epoch,
                  e.fidelity,e.provenance,e.size,e.checksum,json_extract(e.data,'$.witness') AS witness
           FROM ordered o JOIN #events e USING(id)
           WHERE o.turn IN (SELECT value FROM json_each(?)) ORDER BY o.ordinal""",
        sid,
        cut,
        canonical([group["turn"] for group in page]),
    )
    turns = {}
    byte_budget = 256 << 10
    for row in rows:
        item = turns.setdefault(
            row["turn"],
            {
                "turn_ref": row["turn"],
                "session_ref": sid,
                "first_ordinal": row["ordinal"],
                "members": [],
                "incompleteCalls": set(),
                "status": "observed",
            },
        )
        item["last_ordinal"] = row["ordinal"]
        record = {
            k: row[k] for k in ("ref", "step", "action", "call", "kind", "epoch", "fidelity", "provenance")
        }
        if row["call"] and not row["complete"]:
            item["incompleteCalls"].add(row["call"])
        if row["witness"]:
            record["witness"] = json.loads(row["witness"])
            item["status"] = "partial"
        if row["kind"] == "gap" or row["fidelity"] in {"quota", "oversize", "withheld", "truncated"}:
            item["status"] = "partial"
        if p.get("verbatim") and row["size"] is not None:
            if row["size"] <= min(byte_budget, CHUNK):
                record["bytes"] = base64.b64encode(v.bytes(row)).decode()
                byte_budget -= row["size"]
            else:
                record["omitted"] = True
                item["status"] = "partial"
        item["members"].append(record)
    for t in turns.values():
        t["incompleteCalls"] = sorted(t["incompleteCalls"])
    return list(turns.values()), following


def action_tables(rows):
    groups = defaultdict(list)
    curated = []
    for row in rows:
        if row["action"]:
            groups[row["action"]].append(row)
        if row["kind"] in {"curation", "open"}:
            curated.append(row)
    actions, pointers, links = [], {}, {}
    for action, events in groups.items():
        proposal = next((r for r in events if r["kind"] == "proposal"), None)
        declared = next((r for r in reversed(events) if "grounding" in r["data"] and not r["veto"]), None)
        g = declared["data"]["grounding"] if declared else {"status": "unreported", "sources": []}
        outcomes = [r for r in events if r["kind"] in {"result", "test_result", "error", "denial"}]
        results = {
            r["data"].get("result", {"error": "failure", "denial": "denied"}.get(r["kind"], "unknown"))
            for r in outcomes
        }
        result = "conflicting" if len(results) > 1 else next(iter(results), "unknown")
        actions.append(
            {
                "action_ref": action,
                "proposal_ref": proposal and proposal["ref"],
                "declaration_ref": declared and declared["ref"],
                "grounding_status": g["status"],
                "result": result,
                "outcome_ref": outcomes[-1]["ref"] if len(outcomes) == 1 else None,
            }
        )
        if not declared or not proposal:
            continue
        for source in g["sources"]:
            targets = proposal["data"]["targets"]
            path = source.get("target", targets[0] if len(targets) == 1 else None)
            for module in proposal["data"]["mapping"].get(path) or [None]:
                link = {
                    "module_ref": module,
                    "resource_ref": source["resource"],
                    "action_ref": action,
                    "declaration_ref": declared["ref"],
                    "revision_ref": source.get("revision"),
                    "locator": source.get("locator"),
                    "property": source["property"],
                    "relation": "cited",
                    "result": result,
                }
                key = digest(canonical(link))[:32]
                pointers[key] = {"row_ref": key, **link}
    for row in curated:
        data = row["data"]
        pointer = data.get("pointer", data)
        if "resource" not in pointer:
            continue
        mapping = data["mapping"]
        targets = [pointer["target"]] if "target" in pointer else list(mapping)
        for module in {m for t in targets for m in mapping.get(t, [])} or {None}:
            key = digest(canonical([row["ref"], module]))[:32]
            links[key] = {
                "row_ref": key,
                "basis_ref": row["ref"],
                "module_ref": module,
                "mapping_ref": module.partition("@")[2] if module else None,
                "resource_ref": pointer["resource"],
                "revision_ref": pointer.get("revision"),
                "relation": "curated" if row["kind"] == "curation" else "opened",
            }
    return {"actions": actions, "action_sources": list(pointers.values()), "module_links": list(links.values())}


def timeline(v, session=None, selection=None):
    conditions, args = [], []
    if session is not None:
        conditions.append("r.sid=?")
        args.append(ident(session))
    if selection is not None:
        if not selection:
            return []
        conditions.append("e.ref IN (" + ",".join("?" for _ in selection) + ")")
        args.extend(selection)
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    raw = v.sql(
        """SELECT e.*,r.sid,r.pos,s.run,s.task,s.snapshot,x.reason AS veto FROM #events e
                 JOIN #receipts r USING(id) JOIN #streams s USING(sid)
                 LEFT JOIN #veto x ON x.ref=e.ref"""
        + where
        + " ORDER BY e.id LIMIT 2001",
        *args,
    ).fetchall()
    require(len(raw) <= 2000 and sum(len(r["data"]) for r in raw) <= 4 << 20, "LIMIT")
    return [{**dict(row), "data": json.loads(row["data"])} for row in raw]


def source_links(v, p):
    fields(p, "", "module resource relation revision action limit cursor")
    tables = action_tables(timeline(v))
    rows = tables["action_sources"] + tables["module_links"]
    for k, name in [
        ("module", "module_ref"),
        ("resource", "resource_ref"),
        ("revision", "revision_ref"),
        ("action", "action_ref"),
        ("relation", "relation"),
    ]:
        if k in p:
            rows = [r for r in rows if r.get(name) == p[k]]
    return sorted(rows, key=lambda r: (r.get("module_ref") or "", r["resource_ref"], r["row_ref"]))


def coverage(v, streams):
    records = [
        {
            "session_ref": s["session_ref"],
            "kind": "session",
            "interval_ref": s["session_ref"],
            "state": s["coverage"],
            "reason": "admitted stream only",
        }
        for s in streams
    ]
    sessions = {s["session_ref"] for s in streams}
    rows = v.sql(
        """SELECT r.sid,e.kind,e.ref,e.fidelity FROM #events e JOIN #receipts r USING(id)
                  WHERE e.kind='gap' OR e.fidelity IN ('quota','oversize','withheld','truncated')
                  ORDER BY e.id LIMIT 2001"""
    )
    records.extend(
        {
            "session_ref": r["sid"],
            "kind": r["kind"],
            "interval_ref": r["ref"],
            "state": "partial",
            "reason": "gap" if r["kind"] == "gap" else r["fidelity"],
        }
        for r in rows
        if r["sid"] in sessions
    )
    return records


def sql_query(v, p, claims):
    v.a.feature("sql")
    fields(p, "sql", "bindings session selection")
    streams = stream_rows(v, {"session": p["session"]} if "session" in p else {})
    rows = timeline(v, p.get("session"), p.get("selection"))
    if "selection" in p:
        sessions = {r["sid"] for r in rows}
        streams = [s for s in streams if s["session_ref"] in sessions]
    refs = {r["ref"] for r in rows}
    relations = {
        **action_tables(rows),
        "claims": [c for c in claims if c["ref"] in refs],
        "coverage": coverage(v, streams),
        "sessions": streams,
        "events": [],
        "turns": [],
        "links": [
            dict(e) for e in v.sql("SELECT * FROM #edges") if e["source"] in refs and e["target"] in refs
        ],
    }
    by_session = defaultdict(int)
    turns = {}
    entries = ((r["ref"], v.bytes(r), 0) for r in rows if r["size"] is not None and r["fidelity"] != "binary")
    excerpts = {ref: text for ref, _, _, text in previews(entries, 512)}
    for r in rows:
        sid = r["sid"]
        by_session[sid] += 1
        relations["events"].append(
            {
                "ref": r["ref"],
                "session_ref": sid,
                "turn_ref": r["turn"],
                "step_ref": r["step"],
                "action_ref": r["action"],
                "call_ref": r["call"],
                "ordinal": by_session[sid],
                "observed_at": r["observed"],
                "kind": r["kind"],
                "provenance": r["provenance"],
                "fidelity": "excerpt" if (r["size"] or 0) > 512 else r["fidelity"],
                "scope_ref": r["scope"],
                "run_ref": r["run"],
                "text": excerpts.get(r["ref"]),
            }
        )
        turn = turns.setdefault(
            (sid, r["turn"]),
            {"session_ref": sid, "turn_ref": r["turn"], "first_ordinal": by_session[sid], "status": "observed"},
        )
        turn["last_ordinal"] = by_session[sid]
        if (
            "witness" in r["data"]
            or r["kind"] == "gap"
            or r["fidelity"] in {"quota", "withheld", "truncated", "oversize"}
        ):
            turn["status"] = "partial"
    relations["turns"] = list(turns.values())
    wire = canonical({"tables": relations, "sql": p["sql"], "bindings": p.get("bindings", [])}).encode()
    require(len(wire) <= 4 << 20, "LIMIT")
    try:
        with tempfile.TemporaryDirectory() as tmp:
            result = subprocess.run(
                [sys.executable, "-I", "-S", str(Path(__file__).with_name("query_worker.py"))],
                input=wire,
                capture_output=True,
                check=True,
                timeout=0.5,
                cwd=tmp,
                env={},
            )
        require(len(result.stdout) <= 16384, "QUERY_REJECTED")
        return json.loads(result.stdout)
    except subprocess.TimeoutExpired:
        raise Fault("BUSY") from None
    except subprocess.CalledProcessError as exc:
        codes = {REJECTED: "QUERY_REJECTED", CPU_TIMEOUT: "BUSY", STEP_LIMIT: "LIMIT"}
        raise Fault(codes.get(exc.returncode, "UNAVAILABLE")) from None
    except (ValueError, OSError, subprocess.SubprocessError):
        raise Fault("UNAVAILABLE") from None
