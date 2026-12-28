"""Bounded evidence reduction without delegation or model calls."""

from common import decode, digest, integer, operation, require
from reader import events, window
from storage import PAGE, body, eid_of, ref


@operation(
    "investigate",
    "read",
    "claim",
    "selection depth nodes bytes",
    feature="state",
    archive=True,
    mutation=False,
)
def investigate(b, p):
    from beliefs import derive

    require("read" in b.features, "UNSUPPORTED")
    win = window(b, p)
    rows = events(b, {}, win)
    by_id = {e["eid"]: e for e in rows}
    claims = {c["ref"]: c for c in derive(b, rows)}
    selected = claims.get(p["claim"])
    require(selected and selected["scope_ref"] == b.scope.get("task"), "UNAVAILABLE")
    maximum = integer(p.get("nodes", 64), 1, 64)
    depth = integer(p.get("depth", 2), 0, 8)
    limit = integer(p.get("bytes", PAGE), 1, PAGE)
    consumed = 0
    seen = set()
    citations = []
    missing = set()
    conflicts = set()
    origins = set()
    target = eid_of(b, p["claim"])
    fact = decode(by_id[target]["meta"])["fact"]

    def visit(eid, level):
        nonlocal consumed
        if eid in seen:
            return
        if level > depth or len(seen) >= maximum:
            missing.add("budget")
            return
        event = by_id.get(eid)
        if not event or event["hash"] is None or decode(event["scope"]) != b.scope:
            missing.add("basis unavailable in this view")
            return
        if consumed + event["size"] > limit:
            missing.add("byte budget")
            return
        seen.add(eid)
        raw = body(b, event)
        consumed += len(raw)
        meta = decode(event["meta"])
        citations.append(
            {
                "ref": ref(b, eid),
                "range": [0, len(raw)],
                "digest": digest(raw),
                "kind": event["kind"],
                "fidelity": event["fidelity"],
            }
        )
        if event["kind"] == "measurement" and event["fidelity"] == "exact" and event["role"] == "executor":
            if meta["procedure"] == "scalar-v1" and meta["fact"] == fact and raw.decode() == fact["value"]:
                origins.add(meta["origin"])
        if event["kind"] == "claim":
            for link in b.rows(
                "SELECT source FROM archive.links WHERE relation='contradicts' AND target=?", eid
            ):
                if link["source"] in by_id:
                    conflicts.add(ref(b, link["source"]))
                    visit(link["source"], level + 1)
        for span in meta.get("spans", []):
            before = len(citations)
            visit(span["eid"], level + 1)
            if span["eid"] in seen and len(citations) > before:
                lo, hi = span["range"]
                basis = body(b, by_id[span["eid"]])
                require(digest(basis[lo:hi]) == span["digest"], "INCOMPLETE")

    visit(target, 0)
    if selected["status"] in {"refuted", "stale", "questioned", "superseded"}:
        missing.add("claim no longer eligible")
    if selected["status"] == "working" or len(origins) < 2:
        missing.add("independent confirmation")
    if not selected["evidence"]:
        missing.add("supporting observation")
    return {
        "items": [
            {
                "answer": "supported in scope" if not missing and not conflicts else "unresolved",
                "claim": p["claim"],
                "citations": citations,
                "originRefs": sorted(origins),
                "conflicts": sorted(conflicts),
                "missing": sorted(missing),
                "cost": {"nodes": len(seen), "bytes": consumed, "modelCalls": 0},
            }
        ],
        "view": b.view,
        "coverage": "admitted selection only",
        "truncated": bool(missing & {"budget", "byte budget"}),
    }
