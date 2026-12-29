"""Directed requests in the affected task channel. Independent of optional history."""

from common import array, decode, encode, ident, integer, label, operation, require, uid


def path(value):
    label(value)
    require("\\" not in value and not set(value.split("/")) & {"", ".", ".."})
    return value


def overlaps(left, right):
    return left == right or left.startswith(right + "/") or right.startswith(left + "/")


def validate_delta(p):
    return {
        "family": ident(p["family"]) if p.get("family") else None,
        "summary": label(p["summary"]),
        "scopes": array(p.get("scopes", []), path),
        "assumptions": array(p.get("assumptions", [])),
        "properties": array(p.get("properties", []), label),
        "extra": array(p.get("extra", [])),
        "edition": ident(p["edition"]) if p.get("edition") else None,
        "originTask": ident(p["originTask"]) if p.get("originTask") else None,
    }


def stakeholders(b, delta):
    tasks = b.rows("SELECT * FROM tasks ORDER BY task")
    matches = {}
    for t in tasks:
        reasons = []
        if t["lease"] > b.now:
            if delta["family"] in decode(t["families"]):
                reasons.append("declared family")
            if set(delta["assumptions"]) & set(decode(t["assumptions"])):
                reasons.append("shared assumption")
            if any(overlaps(x, y) for x in delta["scopes"] for y in decode(t["scopes"])):
                reasons.append("scope")
        refs = b.rows(
            """SELECT property,edition,basis FROM xrefs
                        WHERE task=? AND family=? AND active=1 ORDER BY id""",
            t["task"],
            delta["family"],
        )
        if t["task"] in delta["extra"]:
            reasons.append("producer added")
        if refs or reasons:
            matches[t["task"]] = {"reasons": reasons, "dependencies": refs}
    require(set(delta["extra"]) <= set(matches), "UNAVAILABLE")
    while True:
        before = len(matches)
        for t in tasks:
            if t["task"] not in matches and set(decode(t["upstream"])) & matches.keys():
                matches[t["task"]] = {"reasons": ["retained downstream output"], "dependencies": []}
        if before == len(matches):
            break
    results = []
    for t in tasks:
        if t["task"] not in matches:
            continue
        item = matches[t["task"]]
        kind = "confirmed" if any(r["basis"] == "consumed" for r in item["dependencies"]) else "possible"
        results.append(
            dict(
                item,
                task=t["task"],
                channel=t["task"],
                owner=t["owner"],
                generation=t["generation"],
                classification=kind,
                selfCheck=t["owner"] == b.actor,
                route="ready" if t["owner"] and t["routed"] else "needs coordinator",
            )
        )
    return results


def ping(b, request):
    row = b.one("SELECT * FROM requests WHERE id=?", request)
    if row["retired"] or row["ack"] or row["arrived"] is None:
        return
    elapsed = b.now - row["arrived"]
    tick = elapsed // b.timing["intervalMs"]
    if tick <= row["tick"] or elapsed >= b.timing["windowMs"]:
        return
    b.sql(
        "INSERT INTO pings(id,request,tick,target,dispatched) VALUES(?,?,?,?,?)",
        uid(),
        request,
        tick,
        row["target"],
        b.now,
    )
    b.sql("UPDATE requests SET tick=? WHERE id=?", tick, request)


def message(b, exchange, author, target, text, kind, request=None, parent=None):
    mid = uid()
    b.sql(
        """INSERT INTO messages(id,exchange,request,task,author,recipient,kind,body,created,parent)
             VALUES(?,?,?,?,?,?,?,?,?,?)""",
        mid,
        exchange["id"],
        request,
        exchange["task"],
        author,
        target,
        kind,
        label(text, 4096),
        b.now,
        parent,
    )
    return mid


def ask(b, exchange, author, target, text, parent=None):
    task = b.one("SELECT * FROM tasks WHERE task=?", exchange["task"])
    require(task["generation"] == exchange["generation"], "FENCED")
    require(target, "UNAVAILABLE")
    rid = uid()
    modules = task["modules"] if target == task["owner"] else "[]"
    change = b.one("SELECT producer,delta FROM changes WHERE id=?", exchange["change_id"])
    origin = decode(change["delta"]).get("originTask")
    if origin and target != task["owner"] and target == change["producer"]:
        source = b.row("SELECT modules FROM tasks WHERE task=? AND owner=?", origin, target)
        if source:
            modules = source["modules"]
    arrived = b.now if task["routed"] else None
    b.sql(
        """INSERT INTO requests(id,exchange,task,generation,author,target,modules,body,arrived)
             VALUES(?,?,?,?,?,?,?,?,?)""",
        rid,
        exchange["id"],
        task["task"],
        task["generation"],
        author,
        target,
        modules,
        label(text, 4096),
        arrived,
    )
    kind = "workspace" if author == "workspace" else "request"
    mid = message(b, exchange, author, target, text, kind, rid, parent)
    ping(b, rid)
    return {"request": rid, "message": mid, "route": "queued" if arrived is None else "local"}


def stage_exchange(b, change, item, opening=None):
    task = item["task"]
    row = b.row("SELECT * FROM exchanges WHERE change_id=? AND task=?", change["id"], task)
    if row:
        return {"exchange": row["id"], "status": row["status"]}
    xid = uid()
    status = "pending" if item["owner"] else "unassigned"
    b.sql(
        "INSERT INTO exchanges VALUES (?,?,?,?,?,?,?,NULL)",
        xid,
        change["id"],
        task,
        item["generation"],
        encode(item),
        b.now if opening and item["owner"] else None,
        status,
    )
    response = {"exchange": xid, "status": status}
    if item["owner"]:
        note = item["classification"] + " dependency. " + decode(change["delta"])["summary"]
        response.update(
            ask(
                b,
                b.one("SELECT * FROM exchanges WHERE id=?", xid),
                change["producer"] if opening else "workspace",
                item["owner"],
                opening or note,
            )
        )
    return response


@operation(
    "assign",
    "operator",
    "task generation modules",
    "owner scopes families assumptions upstream lease routed",
    feature="review",
)
def assign(b, p):
    task = ident(p["task"])
    prior = b.row("SELECT * FROM tasks WHERE task=?", task)
    generation = integer(p["generation"])
    require((prior["generation"] if prior else 0) == generation, "FENCED")
    owner = ident(p["owner"]) if p.get("owner") else None
    if owner:
        b.one("SELECT actor FROM sessions WHERE actor=? AND active=1 AND expires>?", owner, b.now)
    routed = p.get("routed", True)
    require(isinstance(routed, bool))
    values = [
        owner,
        generation + 1,
        encode(array(p["modules"])),
        encode(array(p.get("scopes", []), path)),
        encode(array(p.get("families", []))),
        encode(array(p.get("assumptions", []))),
        encode(array(p.get("upstream", []))),
        integer(p.get("lease", 0)),
        routed,
        task,
    ]
    if not prior:
        b.sql(
            """INSERT INTO tasks(owner,generation,modules,scopes,families,assumptions,upstream,lease,routed,task)
                 VALUES(?,?,?,?,?,?,?,?,?,?)""",
            *values
        )
    else:
        b.sql(
            """UPDATE tasks SET owner=?,generation=?,modules=?,scopes=?,families=?,assumptions=?,
                 upstream=?,lease=?,routed=? WHERE task=?""",
            *values
        )
        for ex in b.rows("SELECT * FROM exchanges WHERE task=? AND status!='resolved'", task):
            open_requests = b.rows(
                "SELECT * FROM requests WHERE exchange=? AND retired=0 AND ack IS NULL", ex["id"]
            )
            b.sql("UPDATE requests SET retired=1 WHERE exchange=? AND retired=0", ex["id"])
            b.sql(
                "UPDATE exchanges SET generation=?,status=?,disposition=NULL WHERE id=?",
                generation + 1,
                "pending" if owner else "unassigned",
                ex["id"],
            )
            ex["generation"] = generation + 1
            if owner:
                for row in open_requests or [
                    {"body": "Recheck outstanding review", "target": prior["owner"]}
                ]:
                    target = owner if row["target"] == prior["owner"] else row["target"]
                    ask(b, ex, "workspace", target, "Reassigned review. " + row["body"][:900])
    return {"task": task, "generation": generation + 1}


@operation("setRoute", "operator", "task enabled", feature="review")
def route(b, p):
    require(isinstance(p["enabled"], bool))
    require(
        b.sql("UPDATE tasks SET routed=? WHERE task=?", p["enabled"], ident(p["task"])).rowcount,
        "UNAVAILABLE",
    )
    if p["enabled"]:
        # Delayed requests must sort after any reads that happened while queued.
        for row in b.rows(
            "SELECT id FROM requests WHERE task=? AND retired=0 AND arrived IS NULL ORDER BY position",
            p["task"],
        ):
            b.sql(
                "UPDATE requests SET arrived=?,position=(SELECT max(position)+1 FROM requests) WHERE id=?",
                b.now,
                row["id"],
            )
            ping(b, row["id"])
    return {"routed": p["enabled"]}


def index_reference(b, task, family, prop, edition, basis, source, run=None):
    ref = uid()
    head = b.row("SELECT serial FROM families WHERE id=?", family)
    position = head["serial"] if head else 0
    b.sql(
        """INSERT INTO xrefs(id,task,family,property,edition,basis,source,run,actor,created,checked,reviewed)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
        ref,
        task,
        family,
        label(prop, 256),
        edition,
        basis,
        source,
        run,
        b.actor,
        b.now,
        position,
        position,
    )
    return ref


@operation("xref", "review host", "task family property edition basis", "source", feature="review")
def xref(b, p):
    task = b.one("SELECT * FROM tasks WHERE task=?", ident(p["task"]))
    require(task["owner"] == b.actor, "UNAVAILABLE")
    require(p["basis"] in {"declared", "opened"})
    if p["basis"] == "opened":
        require("host" in b.roles, "UNSUPPORTED")
    return {
        "xref": index_reference(
            b,
            task["task"],
            ident(p["family"]),
            p["property"],
            ident(p["edition"]),
            p["basis"],
            ident(p.get("source", b.request)),
        )
    }


DELTA = "family scopes assumptions properties extra edition originTask"


@operation("previewImpact", "publisher review", "summary", DELTA, feature="review", mutation=False)
def preview(b, p):
    return {
        "items": stakeholders(b, validate_delta(p)),
        "coverage": "authorized declarations and retained links",
    }


def notify(
    b, delta, change_id, *, severity="advisory", serial=None, opening=None, producer=None, proposal=None
):
    require("review" in b.features, "UNSUPPORTED")
    require(severity in {"advisory", "blocking"})
    producer = producer or b.actor
    change = b.row("SELECT * FROM changes WHERE id=?", change_id)
    if not change:
        if delta.get("originTask"):
            b.one("SELECT 1 FROM tasks WHERE task=? AND owner=?", delta["originTask"], producer)
        b.sql(
            "INSERT INTO changes VALUES(?,?,?,?,?,?,?,?)",
            change_id,
            producer,
            delta["family"],
            encode(delta),
            b.now,
            serial,
            proposal,
            severity,
        )
        change = b.one("SELECT * FROM changes WHERE id=?", change_id)
    else:
        require(change["producer"] == producer and decode(change["delta"]) == delta, "KEY_REUSED")
    contacts = []
    for item in stakeholders(b, delta):
        contacts.append({**item, **stage_exchange(b, change, item, opening)})
    return {
        "change": change_id,
        "contacts": contacts,
        "coverage": "authorized declarations and retained links",
    }


@operation("change", "publisher review", "summary", DELTA + " severity opening", feature="review")
def change(b, p):
    return notify(
        b, validate_delta(p), uid(), severity=p.get("severity", "advisory"), opening=p.get("opening")
    )


def visible_exchange(b, xid):
    row = b.one(
        """SELECT x.*, t.owner,t.routed,c.producer,c.happened,c.delta,c.severity
                   FROM exchanges x JOIN tasks t ON x.task=t.task JOIN changes c ON x.change_id=c.id
                   WHERE x.id=? AND x.generation=t.generation""",
        ident(xid),
    )
    require(b.actor in {row["owner"], row["producer"]} or "operator" in b.roles, "UNAVAILABLE")
    return row


@operation("contact", "publisher review", "exchange body", "newQuestion", feature="review")
def contact(b, p):
    ex = visible_exchange(b, p["exchange"])
    require(ex["producer"] == b.actor and ex["owner"], "UNAVAILABLE")
    require(type(p.get("newQuestion", False)) is bool)
    b.sql("UPDATE exchanges SET opened=COALESCE(opened,?) WHERE id=?", b.now, ex["id"])
    row = b.row(
        """SELECT * FROM requests WHERE exchange=? AND retired=0 AND target=?
                   ORDER BY position LIMIT 1""",
        ex["id"],
        ex["owner"],
    )
    if not row or p.get("newQuestion"):
        b.sql("UPDATE exchanges SET status='pending' WHERE id=?", ex["id"])
        return ask(b, ex, b.actor, ex["owner"], p["body"])
    return {
        "request": row["id"],
        "message": message(b, ex, b.actor, ex["owner"], p["body"], "contact", row["id"]),
    }


@operation("reply", "review publisher", "request body", "question disposition", feature="review")
def reply(b, p):
    req = b.one(
        "SELECT * FROM requests WHERE id=? AND retired=0 AND target=? AND arrived IS NOT NULL",
        ident(p["request"]),
        b.actor,
    )
    ex = visible_exchange(b, req["exchange"])
    require(ex["generation"] == req["generation"], "FENCED")
    disposition = p.get("disposition", "seen")
    require(disposition in {"seen", "not_applicable", "dispute", "proposal", "agree", "result"})
    target = ex["producer"] if b.actor == ex["owner"] else ex["owner"]
    parent = b.one("SELECT id FROM messages WHERE request=? ORDER BY position LIMIT 1", req["id"])
    mid = message(b, ex, b.actor, target, p["body"], disposition, req["id"], parent["id"])
    b.sql("UPDATE requests SET ack=COALESCE(ack,?) WHERE id=?", mid, req["id"])
    if disposition != "seen":
        b.sql("UPDATE exchanges SET disposition=? WHERE id=?", disposition, ex["id"])
    result = {"reply": mid, "acknowledged": req["id"]}
    if "question" in p:
        result["followup"] = ask(b, ex, b.actor, target, p["question"], mid)
    return result


@operation("channel", "review publisher operator", "exchange", "after", feature="review", mutation=False)
def channel(b, p):
    ex = visible_exchange(b, p["exchange"])
    require(ex["routed"], "UNAVAILABLE")
    rows = b.rows(
        "SELECT * FROM messages WHERE exchange=? AND position>? ORDER BY position LIMIT 51",
        ex["id"],
        integer(p.get("after", 0)),
    )
    elapsed = ex["opened"] - ex["happened"] if ex["opened"] is not None else None
    return {
        "items": rows[:50],
        "truncated": len(rows) > 50,
        "producerDelayMs": elapsed,
        "disposition": ex["disposition"],
        "status": ex["status"],
        "effect": "unverified",
    }


@operation("tick", "operator review publisher", feature="review")
def tick(b, p):
    for row in b.rows(
        """SELECT r.id FROM requests r JOIN tasks t ON t.task=r.task
                      WHERE retired=0 AND ack IS NULL AND t.routed=1 AND (target=? OR ?)""",
        b.actor,
        "operator" in b.roles,
    ):
        ping(b, row["id"])
    return {"advanced": True}


@operation("inbox", "review publisher operator", optional="after", feature="review", mutation=False)
def inbox(b, p):
    rows = b.rows(
        """SELECT p.position,p.id,p.request,p.tick,p.dispatched,r.task,r.author,r.exchange,r.body
                  FROM pings p JOIN requests r ON r.id=p.request JOIN tasks t ON r.task=t.task
                  WHERE p.target=? AND r.retired=0 AND r.ack IS NULL AND p.position>?
                  AND t.routed=1 AND p.received IS NULL ORDER BY p.position LIMIT 51""",
        b.actor,
        integer(p.get("after", 0)),
    )
    return {"items": rows[:50], "truncated": len(rows) > 50}


@operation("received", "host", "ping", feature="review")
def received(b, p):
    require(
        b.sql(
            "UPDATE pings SET received=COALESCE(received,?) WHERE id=? AND target=?",
            b.now,
            ident(p["ping"]),
            b.actor,
        ).rowcount,
        "UNAVAILABLE",
    )
    return {"delivery": p["ping"]}


@operation(
    "outstanding", "operator publisher review", optional="task after", feature="review", mutation=False
)
def outstanding(b, p):
    items = b.rows(
        """SELECT x.id AS exchange,x.change_id,x.task,x.status,x.opened,x.disposition,
                     c.producer,t.owner,t.routed,r.id AS request,r.arrived,r.target,r.ack
                     FROM exchanges x JOIN tasks t ON x.task=t.task JOIN changes c ON x.change_id=c.id
                     LEFT JOIN requests r ON r.exchange=x.id AND r.retired=0
                     WHERE (c.producer=? OR t.owner=? OR ?) AND (? IS NULL OR t.task=?)
                     ORDER BY c.happened,x.id,r.position LIMIT 51 OFFSET ?""",
        b.actor,
        b.actor,
        "operator" in b.roles,
        p.get("task"),
        p.get("task"),
        integer(p.get("after", 0)),
    )
    for item in items:
        item["timedOut"] = bool(
            item["arrived"] is not None
            and not item["ack"]
            and b.now >= item["arrived"] + b.timing["windowMs"]
        )
    return {"items": items[:50], "truncated": len(items) > 50}


def participants(b, p):
    ex = visible_exchange(b, p["exchange"])
    require(ex["owner"] and b.actor in {ex["producer"], ex["owner"]} and ex["routed"], "UNAVAILABLE")
    require(ex["producer"] != ex["owner"], "UNAVAILABLE")
    return ex, ex["owner"] if b.actor == ex["producer"] else ex["producer"]


@operation("proposeTerms", "review publisher", "exchange terms work check", "supersedes", feature="review")
def propose_terms(b, p):
    ex, target = participants(b, p)
    prior = b.row(
        "SELECT * FROM offers WHERE exchange=? AND generation=? AND replaced_by IS NULL",
        ex["id"],
        ex["generation"],
    )
    require((prior and prior["id"]) == p.get("supersedes"), "FENCED")
    pid = uid()
    terms = encode(
        {
            "proposal": pid,
            "terms": label(p["terms"]),
            "work": label(p["work"]),
            "check": label(p["check"]),
            "supersedes": p.get("supersedes"),
        }
    )
    if prior:
        b.sql("UPDATE offers SET replaced_by=? WHERE id=?", pid, prior["id"])
        b.sql("UPDATE requests SET retired=1 WHERE id=? AND ack IS NULL", prior["request"])
    request = ask(b, ex, b.actor, target, terms)
    b.sql(
        "INSERT INTO offers VALUES(?,?,?,?,?,?,?,NULL,NULL)",
        pid,
        ex["id"],
        ex["generation"],
        b.actor,
        target,
        request["request"],
        terms,
    )
    b.sql("UPDATE exchanges SET status='negotiating' WHERE id=?", ex["id"])
    return {"proposal": pid, **request}


def current_terms(b, p, ex):
    return b.one(
        """SELECT * FROM offers WHERE id=? AND exchange=? AND generation=? AND replaced_by IS NULL""",
        ident(p["proposal"]),
        ex["id"],
        ex["generation"],
    )


@operation("acceptTerms", "review publisher", "exchange proposal", feature="review")
def accept_terms(b, p):
    ex, _ = participants(b, p)
    offer = current_terms(b, p, ex)
    require(offer["recipient"] == b.actor and not offer["accepted"], "UNAVAILABLE")
    result = reply(
        b, {"request": offer["request"], "disposition": "agree", "body": "Agreed to " + offer["id"]}
    )
    b.sql("UPDATE offers SET accepted=? WHERE id=?", result["reply"], offer["id"])
    b.sql("UPDATE exchanges SET status='agreed' WHERE id=?", ex["id"])
    return {"proposal": offer["id"], "terms": decode(offer["terms"]), **result}


@operation("reportResult", "review publisher", "exchange proposal outcome evidence", feature="review")
def outcome(b, p):
    ex, target = participants(b, p)
    offer = current_terms(b, p, ex)
    require(offer["accepted"], "UNRESOLVED")
    locator = ident(p["evidence"])
    report = encode({"proposal": offer["id"], "outcome": label(p["outcome"]), "evidence": locator})
    mid = message(b, ex, b.actor, target, report, "result", offer["request"], offer["accepted"])
    oid = uid()
    b.sql("INSERT INTO outcomes VALUES(?,?,?,?,?,?)", oid, offer["id"], b.actor, mid, locator, b.now)
    return {"report": oid, "message": mid, "verification": "pending"}
