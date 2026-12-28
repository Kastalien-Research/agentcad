"""Host observations and agent-supplied action sources have different witnesses."""

from common import array, decode, digest, encode, fields, ident, integer, label, mac, operation, require
from publication import standing
from review import path
from storage import (
    HOST_KINDS,
    OUTCOMES,
    action_key,
    append,
    body,
    eid_of,
    inspect_text,
    lookup,
    ref,
    stream,
    veto,
)


def safe_text(value):
    return inspect_text(label(value, 256))


def target(value):
    require(not value.startswith(("decisions/", ".claude/", "docs/wiki/", ".git/")))
    return inspect_text(path(value))


def resource(value):
    return safe_text(path(value))


def declaration(value, targets):
    fields(value, "status", "sources")
    state = value["status"]
    require(state in {"cited", "unknown", "none"})

    def citation(item):
        fields(item, "resource property", "revision locator target")
        resource(item["resource"])
        safe_text(item["property"])
        if "revision" in item:
            ident(item["revision"])
        if "locator" in item:
            safe_text(item["locator"])
        if "target" in item:
            require(item["target"] in targets)
        return item

    pointers = array(value.get("sources", []), citation, 16)
    require(bool(pointers) == (state == "cited"))
    return {"status": state, "sources": pointers}


def mapping(b, targets):
    data = b.project.get("mapping", {})
    source = mac(
        b.key, [b.project["id"], b.project["worktree"], b.scope.get("tree"), data.get("modules", [])]
    )[:24]
    mapped = {target: [] for target in targets}
    for row in data.get("targets", []):
        require(row["path"] in mapped)
        mapped[row["path"]] = [ident(name) + "@" + source for name in row["modules"]]
    return {"mapping": source, "targets": mapped}


CAPTURE = (
    "position through generation turn step call action observed payload result nativeHost nativeSession child "
    "tool targets grounding measurement reason"
)


@operation("capture", "capture", "kind native", CAPTURE, feature="capture", archive=True)
def capture(b, p):
    kind = p["kind"]
    require(kind in HOST_KINDS)
    if any(k in p for k in ("nativeHost", "nativeSession", "child")):
        require(
            (p.get("nativeHost"), p.get("nativeSession"), p.get("child", ""))
            == (b.session["host"], b.session["session"], b.session["child"]),
            "UNAUTHENTICATED",
        )
    meta = {}
    if "tool" in p:
        meta["tool"] = ident(p["tool"])
    if "reason" in p:
        require(
            p["reason"] in {"drop", "denied", "timeout", "omission", "unsupported", "interrupted", "quota"}
        )
        meta["reason"] = p["reason"]
    if kind == "gap":
        require("reason" in meta and "payload" not in p)
    if kind == "proposal":
        require("action" in p)
        targets = array(p.get("targets", []), target)
        meta.update(mapping(b, targets))
        if "grounding" in p:
            meta["grounding"] = declaration(p["grounding"], targets)
    else:
        require(not ({"targets", "grounding"} & p.keys()))
    role = "host"
    if kind in OUTCOMES:
        if kind == "test_result":
            require("witness" in b.roles, "UNSUPPORTED")
            require(p.get("result") in {"passed", "failed"})
            role = "executor"
            meta["result"] = p["result"]
        elif kind == "effect":
            require("witness" in b.roles, "UNSUPPORTED")
            role = "executor"
            meta["result"] = "observed"
        else:
            meta["result"] = {"tool_error": "failed", "denied": "denied", "result": "returned"}.get(
                kind, "unknown"
            )
    if kind == "measurement":
        require("witness" in b.roles, "UNSUPPORTED")
        m = fields(p["measurement"], "subject predicate value family procedure", "unit")
        role = "executor"
        meta["fact"] = {key: safe_text(m[key]) for key in ["subject", "predicate", "value"]}
        if "unit" in m:
            meta["fact"]["unit"] = safe_text(m["unit"])
        meta["origin"] = mac(b.key, [b.vault["id"], ident(m["family"])])[:32]
        meta["procedure"] = ident(m["procedure"])
        require(
            p.get("payload", {}).get("value") == m["value"]
            and p["payload"].get("encoding") == "text"
            and p["payload"].get("fidelity", "exact") == "exact",
            "UNVERIFIED",
        )
        if "bodies" not in b.features or kind not in b.classes.get("text", []):
            meta = {}
    else:
        require("measurement" not in p)
    receipt = append(b, kind, role, p, meta, payload=p.get("payload"), native=ident(p["native"]))
    if receipt.get("kind") == "measurement" and receipt["fidelity"] == "exact":
        from beliefs import examine

        examine(
            b,
            meta["fact"],
            eid_of(b, receipt["ref"]),
            trusted=meta["procedure"] == b.scope.get("validator") == "scalar-v1",
        )
    if kind == "proposal" and "grounding" not in p:
        receipt["grounding"] = "unreported"
        receipt["requestGrounding"] = True
    return standing(b, receipt)


@operation(
    "propose",
    "capture",
    "native action grounding",
    "targets tool turn step call position generation",
    feature="capture",
    archive=True,
)
def propose(b, p):
    return capture(b, dict(p, kind="proposal"))


@operation("ground", "report", "action grounding", "supersedes", feature="capture", archive=True)
def ground(b, p):
    key = action_key(b, p["action"])
    # Either the native action name or this session's returned opaque handle
    # identifies the proposal. Other sessions cannot correct its declaration.
    if b.row(
        """SELECT 1 FROM archive.events e JOIN archive.streams s ON s.sid=e.sid
                WHERE e.kind='proposal' AND e.action=? AND s.namespace=?""",
        p["action"],
        mac(b.key, [b.vault["id"], b.session["sid"]]),
    ):
        key = p["action"]
    proposal = b.one(
        "SELECT * FROM archive.events WHERE action=? AND kind='proposal' ORDER BY seq LIMIT 1", key
    )
    original = decode(proposal["meta"])
    latest = b.row(
        "SELECT * FROM archive.events WHERE action=? AND kind='declaration' ORDER BY seq DESC LIMIT 1", key
    )
    prior = latest or (proposal if "grounding" in original else None)
    if prior:
        require("supersedes" in p and eid_of(b, p["supersedes"]) == prior["eid"], "FENCED")
    else:
        require("supersedes" not in p)
    links = [("based_on", proposal["eid"])]
    if prior:
        links.append(("supersedes", prior["eid"]))
    meta = {"grounding": declaration(p["grounding"], original["targets"])}
    result = append(b, "declaration", "agent", p, meta, links=links, action_override=key)
    if prior and result.get("kind") == "declaration":
        veto(b, prior["eid"], "superseded")
    return result


@operation(
    "curate", "owner", "module resource revision property", "locator", feature="capture", archive=True
)
def curate(b, p):
    require(
        any(m["module"] == p["module"] for m in b.project.get("mapping", {}).get("modules", [])),
        "UNAVAILABLE",
    )
    data = declaration({"status": "cited", "sources": [{k: v for k, v in p.items() if k != "module"}]}, [])
    source = mapping(b, [])["mapping"]
    meta = {"mapping": source, "module": ident(p["module"]) + "@" + source, "citation": data["sources"][0]}
    return append(b, "curated", "curator", p, meta)


def project_actions(b, events):
    grouped = {}
    curated = []
    sources = {}
    retired = {v["eid"] for v in b.rows("SELECT eid FROM archive.veto WHERE reason='superseded'")}
    for event in events:
        if event["kind"] == "curated":
            m = decode(event["meta"])
            c = m["citation"]
            curated.append(
                {
                    "row_ref": event["eid"],
                    "module_ref": m["module"],
                    "resource_ref": c["resource"],
                    "revision_ref": c["revision"],
                    "relation": "curated",
                    "basis_ref": ref(b, event["eid"]),
                    "mapping_ref": m["mapping"],
                }
            )
        if event["action"]:
            grouped.setdefault(event["action"], []).append(event)
    actions = []
    for key, rows in grouped.items():
        opt = [e for e in rows if e["kind"] == "proposal"]
        proposal = opt[0] if opt else None
        declared = [e for e in rows if e["eid"] not in retired and "grounding" in decode(e["meta"])]
        active = declared[-1] if declared else None
        grounding = (
            decode(active["meta"])["grounding"] if active else {"status": "unreported", "sources": []}
        )
        outcomes = [e for e in rows if e["kind"] in OUTCOMES]
        values = {decode(e["meta"])["result"] for e in outcomes}
        definite = values - {"returned", "unknown"}
        result = (
            "conflicting"
            if len(definite) > 1
            else next(iter(definite), None) or ("returned" if "returned" in values else "unknown")
        )
        action = {
            "action_ref": key,
            "proposal_ref": ref(b, proposal["eid"]) if proposal else None,
            "declaration_ref": ref(b, active["eid"]) if active else None,
            "grounding_status": grounding["status"],
            "result": result,
            "outcome_ref": ref(b, outcomes[-1]["eid"]) if outcomes else None,
        }
        actions.append(action)
        targets = decode(proposal["meta"])["targets"] if proposal else {}
        for citation in grounding["sources"]:
            selected = citation.get("target") or (next(iter(targets)) if len(targets) == 1 else None)
            for module in targets.get(selected, []) or [None]:
                item = {
                    "action_ref": key,
                    "declaration_ref": action["declaration_ref"],
                    "module_ref": module,
                    "resource_ref": citation["resource"],
                    "revision_ref": citation.get("revision"),
                    "locator": citation.get("locator"),
                    "property": citation["property"],
                    "relation": "cited",
                    "result": result,
                }
                row_key = digest(item)[:32]
                sources[row_key] = {"row_ref": row_key, **item}
    return actions, list(sources.values()), curated
