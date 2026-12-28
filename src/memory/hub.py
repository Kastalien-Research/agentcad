"""Delivery ledger for Hub command retries, plus a separately approved
membership-checked journal importer. Neither function acknowledges impacts."""

from common import array, decode, encode, ident, integer, mac, operation, require
from review import stage_exchange
from storage import append

EVENTS = {
    "message_posted": "posted",
    "work_change_recorded": "change_report",
    "impact_detected": "impact",
    "problem_claimed": "assignment",
    "work_intent_declared": "assignment",
}


@operation("bindHub", "admin", "actor agent workspace teamRun", "service importTypes")
def bind_hub(b, p):
    service = p.get("service", False)
    require(type(service) is bool)
    types = array(p.get("importTypes", []))
    require(set(types) <= EVENTS.keys())
    workspace = ident(p["workspace"])
    require(not b.row("SELECT 1 FROM hub_links WHERE workspace!=?", workspace), "CONFLICT")
    b.sql(
        "INSERT INTO hub_links VALUES(?,?,?,?,?,?)",
        ident(p["actor"]),
        ident(p["agent"]),
        workspace,
        ident(p["teamRun"]),
        service,
        encode(types),
    )
    return {"bound": True}


def bound(b):
    return b.one("SELECT * FROM hub_links WHERE actor=?", b.actor)


@operation("hubPlan", "relay", feature="review", mutation=False)
def plan(b, p):
    hub = bound(b)
    changes = []
    for row in b.rows(
        """SELECT c.* FROM changes c LEFT JOIN proposals p ON c.proposal=p.id
                       WHERE producer=? AND (p.state IS NULL OR p.state='shipped' OR c.id!=p.id)
                       AND NOT EXISTS(SELECT 1 FROM hub_posts WHERE local=c.id)
                       ORDER BY happened,id LIMIT 20""",
        b.actor,
    ):
        delta = decode(row["delta"])
        changes.append(
            {
                "id": row["id"],
                "method": "recordWorkChange",
                "args": {
                    "kind": "project-reference",
                    "summary": delta["summary"],
                    "severity": row["severity"],
                    "scopes": delta["scopes"],
                    "contractRefs": [delta["family"]] if delta["family"] else [],
                    "assumptionIds": delta["assumptions"],
                },
            }
        )
    posts = []
    for row in b.rows(
        """SELECT m.*,t.owner,h.agent AS target,x.change_id FROM messages m
                       JOIN exchanges x ON x.id=m.exchange JOIN tasks t ON t.task=m.task
                       LEFT JOIN hub_links h ON t.owner=h.actor
                       LEFT JOIN requests r ON r.id=m.request
                       WHERE (m.author=? OR (m.author='workspace' AND ?))
                       AND m.hub IS NULL AND t.routed=1 AND r.retired=0 AND x.generation=t.generation
                       ORDER BY m.position LIMIT 20""",
        b.actor,
        hub["is_service"],
    ):
        body = {
            "sender": row["author"],
            "exchange": row["exchange"],
            "request": row["request"],
            "change": row["change_id"],
            "kind": row["kind"],
            "body": row["body"],
            "parent": row["parent"],
        }
        posts.append(
            {
                "id": row["id"],
                "method": "postMessage",
                "owner": row["target"],
                "args": {"problemId": row["task"], "content": encode(body)},
            }
        )
    return {
        "scope": {"agentId": hub["agent"], "workspaceId": hub["workspace"]},
        "teamRunId": hub["team_run"],
        "items": changes + posts,
    }


@operation("hubReceipt", "relay", "local external", "impacts", feature="review")
def confirm(b, p):
    hub = bound(b)
    local = ident(p["local"])
    remote = ident(p["external"])
    impacts = p.get("impacts", [])
    if remote.startswith("msg:"):
        require(remote == "msg:uc-" + local)
        require(
            b.sql(
                """UPDATE messages SET hub=?,readback=? WHERE id=? AND hub IS NULL AND
                     (author=? OR (author='workspace' AND ?))""",
                remote,
                b.now,
                local,
                b.actor,
                hub["is_service"],
            ).rowcount,
            "UNAVAILABLE",
        )
        require(not impacts)
    else:
        require(remote == "chg:uc-" + local)
        change = b.one("SELECT * FROM changes WHERE id=? AND producer=?", local, b.actor)
        require(isinstance(impacts, list) and len(impacts) <= 128)
        for item in impacts:
            fields = {"impactId", "targetProblemId", "targetAgentId", "targetIntentGeneration", "changeId"}
            require(item.keys() == fields and item["changeId"] == remote)
            integer(item["targetIntentGeneration"], 1)
            for field in fields - {"targetIntentGeneration"}:
                require(isinstance(item[field], str) and len(item[field]) <= 1024)
            task = b.row(
                """SELECT t.* FROM tasks t JOIN hub_links h ON t.owner=h.actor
                         WHERE task=? AND h.agent=?""",
                item["targetProblemId"],
                item["targetAgentId"],
            )
            if task:
                stage_exchange(
                    b,
                    change,
                    {
                        "task": task["task"],
                        "generation": task["generation"],
                        "owner": task["owner"],
                        "classification": "possible",
                        "reasons": ["Hub impact"],
                    },
                )
    b.sql("INSERT INTO hub_posts VALUES(?,?,?,?)", local, remote, encode(impacts), b.now)
    return {"verifiedPost": remote, "impacts": impacts}


FEED_SCOPE = "actor audience epoch startAfter head"


@operation("previewFeed", "admin", FEED_SCOPE, feature="import", mutation=False)
def preview_feed(b, p):
    grant = b.one("SELECT * FROM hub_links WHERE actor=?", ident(p["actor"]))
    vault = b.one("SELECT * FROM vaults WHERE name=? AND active=1", ident(p["audience"]))
    start = integer(p["startAfter"])
    head = integer(p["head"], start)
    types = decode(grant["import_types"])
    require(types and {EVENTS[t] for t in types} <= set(decode(vault["classes"])["kinds"]), "UNSUPPORTED")
    plan = {
        "actor": grant["actor"],
        "workspace": grant["workspace"],
        "epoch": ident(p["epoch"]),
        "startAfter": start,
        "reportedHead": head,
        "audience": vault["name"],
        "types": types,
        "historical": head > start,
        "estimateLogicalBytes": (head - start) * 384,
        "fidelity": "coordination metadata only",
        "omitted": "all bodies and non-approved event kinds",
        "sensitive": "authorized interaction metadata",
        "publication": "none",
    }
    return {**plan, "preview": mac(b.key, [plan, vault["incarnation"], b.identity["epoch"]])}


@operation("approveFeed", "admin", FEED_SCOPE + " preview", feature="import")
def approve_feed(b, p):
    plan = preview_feed(b, p)
    require(plan["preview"] == p["preview"], "STALE_VIEW")
    require(not plan["historical"] or "history" in b.features, "UNSUPPORTED")
    vault = b.one("SELECT id FROM vaults WHERE name=?", p["audience"])
    b.sql(
        "INSERT INTO feed_rules VALUES(?,?,?,?,?)",
        vault["id"],
        p["actor"],
        p["epoch"],
        p["startAfter"],
        plan["historical"],
    )
    return {"approved": p["preview"]}


@operation("leaseFeed", "importer", "epoch startAfter", "backfill", feature="import", archive=True)
def lease_feed(b, p):
    hub = bound(b)
    workspace = hub["workspace"]
    epoch = ident(p["epoch"])
    start = integer(p["startAfter"])
    if p.get("backfill"):
        require("history" in b.features, "UNSUPPORTED")
    rule = b.one("SELECT * FROM feed_rules WHERE vault=? AND actor=?", b.vault["id"], b.actor)
    require(
        rule["epoch"] == epoch
        and rule["start"] == start
        and bool(rule["historical"]) == p.get("backfill", False),
        "RESYNC",
    )
    b.sql(
        """INSERT INTO feed_writers VALUES(?,?) ON CONFLICT(vault)
             DO UPDATE SET grant_id=excluded.grant_id""",
        b.vault["id"],
        b.grant["id"],
    )
    prior = b.row("SELECT * FROM feeds WHERE issuer=? AND workspace=?", b.vault["id"], workspace)
    if prior:
        require(prior["epoch"] == epoch and start == prior["start"], "RESYNC")
        b.sql(
            "UPDATE feeds SET generation=generation+1,expires=? WHERE issuer=? AND workspace=?",
            b.now + 60000,
            b.vault["id"],
            workspace,
        )
    else:
        b.sql(
            "INSERT INTO feeds VALUES(?,?,?,?,?,?,?)",
            b.vault["id"],
            workspace,
            epoch,
            start,
            start,
            1,
            b.now + 60000,
        )
    return checkpoint(b, {})


@operation("feed", "importer", feature="import", archive=True, mutation=False)
def checkpoint(b, p):
    hub = bound(b)
    require(
        b.row("SELECT 1 FROM feed_writers WHERE vault=? AND grant_id=?", b.vault["id"], b.grant["id"]),
        "FENCED",
    )
    rule = b.one("SELECT historical FROM feed_rules WHERE vault=? AND actor=?", b.vault["id"], b.actor)
    require(not rule["historical"] or "history" in b.features, "UNSUPPORTED")
    current = b.one("SELECT * FROM feeds WHERE issuer=? AND workspace=?", b.vault["id"], hub["workspace"])
    return {
        "workspaceId": hub["workspace"],
        "agentId": hub["agent"],
        "epoch": current["epoch"],
        "after": current["cut"],
        "generation": current["generation"],
        "expires": current["expires"],
    }


@operation("importPage", "importer", "generation epoch events", "head", feature="import", archive=True)
def import_page(b, p):
    hub = bound(b)
    current = checkpoint(b, {})
    require(current["generation"] == integer(p["generation"]) and current["expires"] > b.now, "FENCED")
    require(current["epoch"] == ident(p["epoch"]), "RESYNC")
    rows = p["events"]
    require(isinstance(rows, list) and len(rows) <= 100, "LIMIT")
    cut = current["after"]
    head = integer(p["head"]) if "head" in p else None
    require(head is None or head >= cut, "RESYNC")
    workspace, vault = current["workspaceId"], b.vault["id"]
    last = None
    for entry in rows:
        require(
            entry.keys()
            == {
                "sequence",
                "aggregateRevision",
                "workspaceId",
                "eventId",
                "type",
                "schemaVersion",
                "commandId",
            }
        )
        require(entry["workspaceId"] == workspace and entry["schemaVersion"] == "hub-event-v1", "RESYNC")
        seq = integer(entry["sequence"], 1)
        integer(entry["aggregateRevision"], 1)
        require(
            (last is None or seq == last + 1) and seq <= cut + 1 and (head is None or seq <= head), "RESYNC"
        )
        last = seq
        signature = mac(b.key, entry)
        if seq <= cut:
            prior = b.row(
                "SELECT * FROM journal WHERE issuer=? AND workspace=? AND sequence=?", vault, workspace, seq
            )
            require(prior and prior["signature"] == signature, "RESYNC")
            continue
        if entry["type"] in decode(hub["import_types"]):
            kind = EVENTS[entry["type"]]
            append(
                b,
                kind,
                "journal",
                {},
                {"event": mac(b.key, [workspace, p["epoch"], seq])[:32]},
                native=["hub", workspace, p["epoch"], seq],
            )
        b.sql("INSERT INTO journal VALUES(?,?,?,?)", vault, workspace, seq, signature)
        cut = seq
    require(rows or head is None or head == cut, "RESYNC")
    b.sql("UPDATE feeds SET cut=? WHERE issuer=? AND workspace=?", cut, vault, workspace)
    return {"after": cut, "coverage": "open upper bound" if head is None else "authorized metadata only"}
