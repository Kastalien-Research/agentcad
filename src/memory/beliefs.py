"""Rebuildable, scope-sensitive graph and opt-in next-step experiment."""

from actions import safe_text
from common import (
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
from reader import events, lease, page, rank, restore_view, snippet, window
from storage import append, body, eid_of, lookup, prefix, ref, veto

SCOPE = {"task", "run", "tree", "environment", "tool", "validator"}
ACTIVE = {"working", "verified"}


def live(b):
    if not SCOPE <= b.scope.keys() or b.scope["validator"] != "scalar-v1":
        return False
    if "registry" in b.features:
        from contracts import require_active

        if not {"manifest", "attempt"} <= b.scope.keys():
            return False
        try:
            require_active(b, b.scope)
        except Exception:
            return False
    return True


def key(fact):
    return fact["subject"], fact["predicate"], fact.get("unit")


def support(b, refs):
    def citation(item):
        fields(item, "ref range")
        event = lookup(b, item["ref"])
        raw = body(b, event)
        require(isinstance(item["range"], list) and len(item["range"]) == 2)
        lo, hi = item["range"]
        integer(lo, 0, len(raw))
        integer(hi, lo + 1, len(raw))
        return {
            "eid": event["eid"],
            "range": [lo, hi],
            "digest": digest(raw[lo:hi]),
            "complete": lo == 0 and hi == len(raw),
        }

    return array(refs, citation, 16)


def require_claim(b, address):
    row = lookup(b, address)
    require(row["kind"] == "claim", "UNAVAILABLE")
    owner = b.one("SELECT scope,actor FROM archive.streams WHERE sid=?", row["sid"])
    require(decode(owner["scope"]) == b.scope, "UNAVAILABLE")
    return row, owner


def examine(b, fact, source, trusted=False):
    for row in b.rows(
        """SELECT e.eid,e.meta FROM archive.events e JOIN archive.streams s ON s.sid=e.sid
                      WHERE s.scope=? AND e.kind='claim' AND e.expires>?""",
        encode(b.scope),
        b.now,
    ):
        prior = decode(row["meta"])["fact"]
        if key(prior) == key(fact) and prior["value"] != fact["value"]:
            veto(b, row["eid"], "refuted" if trusted else "questioned")
            b.sql("INSERT OR IGNORE INTO archive.links VALUES(?,?,?)", source, "contradicts", row["eid"])


@operation(
    "report",
    "report",
    "kind statement",
    "subject predicate value unit citations falsifier terms supersedes validForMs",
    feature="capture",
    archive=True,
)
def report(b, p):
    kind = p["kind"]
    require(kind in {"claim", "observation"})
    require("bodies" in b.features and kind in b.classes.get("text", []), "UNSUPPORTED")
    spans = support(b, p.get("citations", []))
    links = [("based_on", item["eid"]) for item in spans]
    meta = {"spans": spans}
    previous = None
    if "supersedes" in p:
        previous, owner = require_claim(b, p["supersedes"])
        require(owner["actor"] == b.actor and kind == "claim", "UNAVAILABLE")
        links.append(("supersedes", previous["eid"]))
    if kind == "claim" or "subject" in p:
        require(SCOPE <= b.scope.keys())
        meta["fact"] = {name: safe_text(p[name]) for name in ("subject", "predicate", "value")}
        if "unit" in p:
            meta["fact"]["unit"] = safe_text(p["unit"])
        if kind == "claim":
            meta["falsifier"] = safe_text(p["falsifier"])
            meta["terms"] = array(p.get("terms", []), safe_text, 3)
    result = append(
        b,
        kind,
        "agent",
        p,
        meta,
        links=links,
        payload={"encoding": "text", "value": label(p["statement"], 4096)},
        duration=integer(p.get("validForMs", 900000), 1000, 30 * 86400000),
    )
    if result["kind"] == kind:
        if previous:
            veto(b, previous["eid"], "superseded")
        if kind == "observation" and "fact" in meta:
            examine(b, meta["fact"], eid_of(b, result["ref"]))
        if kind == "claim":
            for observed in b.rows(
                """SELECT e.meta FROM archive.events e JOIN archive.streams s ON s.sid=e.sid
                                   WHERE s.scope=? AND e.kind='measurement' AND e.fidelity='exact'
                                   AND e.expires>?""",
                encode(b.scope),
                b.now,
            ):
                source = decode(observed["meta"])
                contrary = source["fact"]
                if key(contrary) == key(meta["fact"]) and contrary["value"] != meta["fact"]["value"]:
                    trusted = source["procedure"] == b.scope.get("validator") == "scalar-v1"
                    veto(b, eid_of(b, result["ref"]), "refuted" if trusted else "questioned")
    return result


@operation("challenge", "report", "claim reason", "citations", feature="capture", archive=True)
def challenge(b, p):
    row, _ = require_claim(b, p["claim"])
    spans = support(b, p.get("citations", []))
    require("bodies" in b.features and "challenge" in b.classes.get("text", []), "UNSUPPORTED")
    reason = safe_text(p["reason"])
    require(len(reason.strip()) >= 8)
    result = append(
        b,
        "challenge",
        "agent",
        p,
        {"spans": spans},
        payload={"encoding": "text", "value": reason},
        links=[("contradicts", row["eid"])] + [("based_on", c["eid"]) for c in spans],
    )
    require(result["kind"] == "challenge", "LIMIT")
    veto(b, row["eid"], "questioned")
    return result


def derive(b, rows):
    # Earlier-only edges make this a topological pass. Every intermediate
    # report must still be in the current eligible scope.
    valid = live(b)
    graph, claims = {}, []
    forbidden = {v["eid"]: v["reason"] for v in b.rows("SELECT * FROM archive.veto")}
    for row in rows:
        eid, kind = row["eid"], row["kind"]
        meta = decode(row["meta"])
        same = valid and decode(row["scope"]) == b.scope
        active = same and eid not in forbidden
        fact = meta.get("fact")
        roots = set()
        spans = meta.get("spans", [])
        depth = 0
        if (
            kind == "measurement"
            and row["role"] == "executor"
            and row["fidelity"] == "exact"
            and (meta["procedure"] == "scalar-v1" and body(b, row).decode() == fact["value"])
        ):
            roots.add(meta["origin"])
        for span in spans:
            parent = graph.get(span["eid"])
            if not parent or not parent["active"]:
                active = False
                continue
            depth = max(depth, parent["depth"] + 1)
            origin = parent["event"]
            lo, hi = span["range"]
            if depth > 32 or digest(body(b, origin)[lo:hi]) != span["digest"]:
                active = False
            if span["complete"] and parent["fact"] == fact:
                roots.update(parent["roots"])
        graph[eid] = {"active": active, "roots": roots, "fact": fact, "depth": depth, "event": row}
        if kind != "claim":
            continue
        status = forbidden.get(eid, "verified" if len(roots) >= 2 else "working")
        if not same or (not active and status in ACTIVE):
            status = "stale"
        claims.append(
            {
                "ref": ref(b, eid),
                "subject": fact["subject"],
                "predicate": fact["predicate"],
                "object": fact["value"],
                "unit": fact.get("unit"),
                "status": status,
                "origins": len(roots),
                "scope_ref": decode(row["scope"]).get("task"),
                "expires": row["expires"],
                "falsifier": meta["falsifier"],
                "terms": meta["terms"],
                "evidence": [{"ref": ref(b, c["eid"]), "range": c["range"]} for c in spans],
            }
        )
    return claims


def current(b, p):
    require(
        "read" in b.features and "state" in b.features and b.scope.get("task") == ident(p["task"]),
        "UNSUPPORTED",
    )
    win = window(b, p)
    require(
        win["cut"] == b.one("SELECT COALESCE(max(seq),0) AS cut FROM archive.events")["cut"], "STALE_VIEW"
    )
    rows = events(b, {}, win)
    scope = [e for e in rows if decode(e["scope"]) == b.scope]
    return win, rows, scope, derive(b, scope)


@operation("state", "read", "task", "kind limit cursor", feature="state", archive=True, mutation=False)
def state(b, p):
    win, rows, scope, claims = current(b, p)
    kind = p.get("kind", "claims")
    if kind == "entities":
        result = [{"name": claim["subject"], "basis": claim["ref"]} for claim in claims]
    elif kind == "constraints":
        result = [
            {"fact": decode(e["meta"])["fact"], "ref": ref(b, e["eid"])}
            for e in scope
            if e["kind"] == "measurement" and e["fidelity"] == "exact"
        ]
    elif kind == "changes":
        result = [
            {"kind": e["kind"], "ref": ref(b, e["eid"])}
            for e in scope
            if e["kind"] in {"challenge", "correction", "measurement"}
        ]
    elif kind in {"claims", "unresolved"}:
        result = [c for c in claims if kind == "claims" or c["status"] != "verified"]
    else:
        require(False)
    uri = prefix(b)[:-2] + "task/" + p["task"] + "/" + kind
    return page(b, p, result, win, uri=uri, projection="graph.v1", context=b.session["context"])


@operation("bindLookup", "owner", "label ref", feature="state", archive=True)
def bind_lookup(b, p):
    item = lookup(b, p["ref"])
    require(
        decode(b.one("SELECT scope FROM archive.streams WHERE sid=?", item["sid"])["scope"]) == b.scope,
        "UNAVAILABLE",
    )
    b.sql(
        "INSERT INTO routes VALUES(?,?,?,?)", b.vault["id"], encode(b.scope), ident(p["label"]), item["eid"]
    )
    return {"binding": p["label"]}


@operation("catalog", "owner", "version tools", feature="tools", archive=True)
def catalog(b, p):
    def parse(tool):
        fields(tool, "name description tags schema")
        ident(tool["name"])
        ident(tool["schema"])
        safe_text(tool["description"])
        array(tool["tags"], safe_text)
        return tool

    items = array(p["tools"], parse, 128)
    require(len({t["name"] for t in items}) == len(items))
    b.sql("UPDATE catalog SET active=0 WHERE vault=?", b.vault["id"])
    b.sql("INSERT INTO catalog VALUES(?,?,?,1)", b.vault["id"], ident(p["version"]), encode(items))
    return {"version": p["version"]}


def tool_rank(tools, terms):
    scores = {}
    for tool in tools:
        score = 0
        for term in set(terms):
            for weight, field in [(4, tool["name"]), (1, tool["description"]), (2, " ".join(tool["tags"]))]:
                if term.casefold() in field.casefold():
                    score += weight
        if score:
            scores[tool["name"]] = score
    return sorted(scores, key=lambda x: (-scores[x], x))[:64]


def reorder(raw, hints, mode, mandatory=()):
    def unique(ids):
        return list(dict.fromkeys(ids))

    base = unique([*mandatory, *raw])[:8]
    if not hints or hints == raw or mode == "raw":
        return base
    if mode == "slot":
        candidates = set(hints) - set(base)
        if not candidates:
            return base

        def score(item):
            r = raw.index(item) + 1 if item in raw else 10000
            h = hints.index(item) + 1
            return (-(1 / (4 + r) if r < 10000 else 0) - 0.25 / (4 + h), r, item)

        return unique([*mandatory, *raw[:6], min(candidates, key=score), *raw])[:8]
    return unique([*mandatory, *hints, *raw])[:8]


def packet(b, claims):
    result = {"context": b.session["context"], "task": b.scope["task"], "claims": [], "omitted": False}
    for c in sorted(claims, key=lambda x: x["status"] in ACTIVE):
        card = {name: c[name] for name in ("ref", "status", "subject", "predicate", "object", "falsifier")}
        if (
            len(result["claims"]) >= 4
            or len(encode({**result, "claims": [*result["claims"], card]}).encode()) > 512
        ):
            result["omitted"] = True
            continue
        result["claims"].append(card)
    return result


SUGGEST = "mode claim threshold catalog tool evidenceRef binding"


@operation("suggest", "read", "task terms", SUGGEST, feature="read", archive=True, mutation=False)
def suggest(b, p):
    terms = array(p["terms"], safe_text, 12)
    require(terms)
    require(p.get("threshold", "immediate") in {"immediate", "corroborated"})
    require("evidenceRef" not in p or "binding" not in p)
    mode = p.get("mode", "raw")
    require(mode in {"raw", "full", "slot"})
    if "state" in b.features:
        win, rows, scope, claims = current(b, p)
    else:
        win = window(b, p)
        rows = scope = events(b, {}, win)
        claims = []
    route = "raw_search"
    if "evidenceRef" in p:
        exact = lookup(b, p["evidenceRef"])
        require(exact["seq"] <= win["cut"], "UNAVAILABLE")
        return {"items": [{"ref": p["evidenceRef"]}], "path": "explicit_ref", "view": b.view}
    if "binding" in p:
        require(live(b), "UNAVAILABLE")
        found = b.one(
            "SELECT event FROM routes WHERE vault=? AND scope=? AND label=?",
            b.vault["id"],
            encode(b.scope),
            ident(p["binding"]),
        )
        address = ref(b, found["event"])
        lookup(b, address)
        return {"items": [{"ref": address}], "path": "binding_lookup", "view": b.view}
    enabled = bool(
        "state" in b.features
        and not b.project.get("wiki")
        and live(b)
        and not any(e["kind"] == "gap" for e in scope)
    )
    candidates = [
        c
        for c in claims
        if c["status"] in ACTIVE
        and c["terms"]
        and (p.get("threshold", "immediate") != "corroborated" or c["origins"] >= 2)
    ]
    if p.get("claim"):
        candidates = [c for c in candidates if c["ref"] == p["claim"]]
    versions = {tuple(c["terms"]) for c in candidates}
    active = candidates[-1] if enabled and len(versions) == 1 else None
    hints = active["terms"] if active and mode != "raw" else []
    evidence = [e for e in rows if e["kind"] not in {"claim", "challenge"}]
    eligible = [e for e in scope if e["kind"] not in {"claim", "challenge"}]
    raw = [row["eid"] for row, _ in rank(b, evidence, terms)]
    ranked = (
        [row["eid"] for row, _ in rank(b, eligible, hints)] if hints and "evidence" in b.features else []
    )
    affected = {eid_of(b, c["ref"]) for c in claims if c["status"] in {"refuted", "questioned"}}
    contrary = [
        e["eid"]
        for e in reversed(scope)
        if e["kind"] in {"challenge", "measurement", "observation"}
        and any(
            x["target"] in affected
            for x in b.rows(
                "SELECT target FROM archive.links WHERE source=? AND relation='contradicts'", e["eid"]
            )
        )
    ]
    mandatory = contrary[:1]
    base = reorder(raw, [], "raw", mandatory)
    selected = reorder(raw, ranked, mode, mandatory)
    tools, raw_tools = [], []
    if "tools" in b.features and "catalog" in p:
        catalog_row = b.one(
            "SELECT tools FROM catalog WHERE vault=? AND active AND version=?",
            b.vault["id"],
            ident(p["catalog"]),
        )
        catalog = decode(catalog_row["tools"])
        if "tool" in p:
            require(p["tool"] in {t["name"] for t in catalog}, "UNAVAILABLE")
            raw_tools = tools = [p["tool"]]
        else:
            canonical = tool_rank(catalog, terms)
            raw_tools = canonical[:8]
            tools = reorder(canonical, tool_rank(catalog, hints), mode)
    elif "tool" in p:
        require(False, "UNSUPPORTED")
    if selected != base or tools != raw_tools:
        route = "conditioned_search"
    index = {e["eid"]: e for e in rows}

    def addresses(items):
        return [ref(b, eid) for eid in items]

    return {
        "items": [
            {"ref": ref(b, eid), **snippet(b, index[eid]), "mandatory": eid in mandatory}
            for eid in selected
        ],
        "path": route,
        "raw": addresses(base),
        "tools": tools,
        "rawTools": raw_tools,
        "displaced": addresses([item for item in base if item not in selected]),
        "displacedTools": [tool for tool in raw_tools if tool not in tools],
        "view": b.view,
        "basis": active and active["ref"],
        "unresolved": len(versions) > 1,
        "packet": packet(b, claims) if enabled and "assembly" in b.features else None,
    }


@operation("assemble", "host", "task terms", SUGGEST, feature="assembly", archive=True, mutation=False)
def assemble(b, p):
    require(
        "read" in b.features and b.grant["destination"] == "host" and not b.project.get("wiki"),
        "UNSUPPORTED",
    )
    result = suggest(b, p)
    require(result.get("packet"), "INCOMPLETE")
    token = lease(
        b,
        {
            "kind": "packet",
            "checkpoint": b.vault["checkpoint"],
            "hash": digest(result),
            "catalog": p.get("catalog"),
        },
    )
    return {**result, "offer": token, "digest": digest(result), "delivery": "built"}


@operation("validateOffer", "host", "offer digest", feature="assembly", archive=True, mutation=False)
def validate_offer(b, p):
    row = restore_view(b, p["offer"], "packet")
    require(
        "read" in b.features
        and not b.project.get("wiki")
        and live(b)
        and b.vault["checkpoint"] == row["checkpoint"]
        and row["hash"] == p["digest"],
        "STALE_VIEW",
    )
    if row.get("catalog"):
        require(
            b.row(
                "SELECT 1 FROM catalog WHERE vault=? AND version=? AND active",
                b.vault["id"],
                row["catalog"],
            ),
            "STALE_VIEW",
        )
    return {"current": True}


@operation("recordExposure", "host", "offer digest phase attempt", feature="exposure", archive=True)
def expose(b, p):
    require("assembly" in b.features)
    validate_offer(b, p)
    require(p["phase"] in {"built", "offered", "approved", "included", "submitted", "unknown", "rejected"})
    rid = uid()
    b.sql(
        "INSERT INTO witnesses VALUES(?,?,?,?,?,?,?,?,?)",
        rid,
        b.actor,
        b.session["sid"],
        ident(p["attempt"]),
        p["phase"],
        p["offer"],
        p["digest"],
        b.now,
        b.now + 604800000,
    )
    return {"receipt": rid, "phase": p["phase"], "modelUse": "unknown"}
