"""Addressed conversations, ownership and durable reminder schedules."""

import json
from collections import defaultdict

from .validation import bounded, canonical, fields, ident, integer, label, opaque, require


def visible(auth, row):
    return "coordinator" in auth.roles or auth.actor in (row["producer"], row["recipient"])


class Exchange:
    def __init__(self, a):
        self.a, self.actor, self.now = a, a.actor, a.clock()
        self.policy = a.policy
        self.coordinator = "coordinator" in a.roles

    def q(self, sql, *args):
        return self.a.db.execute(sql.replace("#", "registry."), args)

    def one(self, sql, *args):
        row = self.q(sql, *args).fetchone()
        require(row, "UNAVAILABLE")
        return dict(row)

    def changed(self):
        self.a.touched.add("registry")
        self.q("UPDATE #authority SET revision=revision+1")

    def owner(self, work, *, live=False):
        row = self.one("SELECT * FROM #assignments WHERE work=? AND retired IS NULL", ident(work))
        if live:
            require(row["owner"] == self.actor and row["lease"] > self.now, "FENCED")
        return row

    def assign(self, p):
        self.a.role("coordinator")
        fields(p, "work modules generation", "owner channel lease retire")
        work = ident(p["work"])
        old = self.q("SELECT * FROM #assignments WHERE work=?", work).fetchone()
        gen = old["generation"] if old else 0
        require(integer(p["generation"]) == gen, "FENCED")
        modules = [ident(m) for m in bounded(p["modules"], 16)]
        owner = ident(p["owner"]) if p.get("owner") else None
        channel = ident(p["channel"]) if p.get("channel") else None
        lease = integer(p.get("lease", 0))
        reason = label(p["retire"]) if "retire" in p else None
        require(not owner or lease > self.now)
        self.q(
            """INSERT INTO #assignments VALUES(?,?,?,?,?,?,?) ON CONFLICT(work)
                  DO UPDATE SET owner=excluded.owner,channel=excluded.channel,modules=excluded.modules,
                  generation=excluded.generation,lease=excluded.lease,retired=excluded.retired""",
            work,
            owner,
            channel,
            canonical(modules),
            gen + 1,
            lease,
            reason,
        )
        if reason:
            self.q("UPDATE #refs SET active=0 WHERE work=?", work)
        for row in self.q(
            """SELECT * FROM #contacts WHERE work=? AND state IN
                          ('open','unassigned','disputed','unroutable','expired')""",
            work,
        ).fetchall():
            self.q("UPDATE #contacts SET state='transferred' WHERE exchange=?", row["exchange"])
            self.q("UPDATE #requests SET replaced=? WHERE exchange=?", self.now, row["exchange"])
            if not reason:
                change = self.one("SELECT * FROM #changes WHERE change=?", row["change"])
                self.notify(change, work, json.loads(row["reasons"]))
        self.changed()
        return {"work": work, "generation": gen + 1, "retired": bool(reason)}

    def dependency(self, p, trusted=False):
        fields(p, "work family property relation", "edition run evidence downstream")
        work = self.owner(p["work"], live=not self.coordinator and not trusted)
        family = ident(p["family"])
        source = self.one("SELECT * FROM #families WHERE family=?", family)
        relation = p["relation"]
        require(relation in {"opened", "intent", "cited", "retained", "assumption", "added", "consumed"})
        if relation == "consumed":
            require(trusted)
        if relation == "opened":
            self.a.role("observer")
        if p.get("edition"):
            self.one(
                "SELECT edition FROM #editions WHERE family=? AND edition=? AND published IS NOT NULL",
                family,
                ident(p["edition"]),
            )
        downstream = ident(p["downstream"]) if p.get("downstream") else None
        if "run" in p and not trusted:
            self.one("SELECT run FROM #runs WHERE work=? AND run=?", work["work"], ident(p["run"]))
        evidence = label(p["evidence"]) if p.get("evidence") else None
        key = opaque()
        self.q(
            """INSERT INTO #refs VALUES(?,?,?,?,?,?,?,?,?,?,1,?)""",
            key,
            work["work"],
            family,
            label(p["property"]),
            p.get("edition"),
            relation,
            p.get("run"),
            evidence,
            source["serial"],
            source["serial"],
            downstream,
        )
        self.changed()
        return {"xref": key, "position": source["serial"]}

    def preview(self, family, properties, extra=()):
        targets = defaultdict(list)
        queue, visited = [family], set()
        for current in queue:
            if current in visited:
                continue
            visited.add(current)
            for r in self.q("SELECT * FROM #refs WHERE family=? AND active=1 ORDER BY id", current):
                if (
                    r["relation"] not in {"opened", "intent", "added"}
                    and current == family
                    and "*" not in properties
                    and r["property"] != "*"
                    and r["property"] not in properties
                ):
                    continue
                targets[r["work"]].append(
                    {
                        "reason": r["relation"],
                        "family": current,
                        "property": r["property"],
                        "loaded": r["edition"],
                        "indirect": current != family,
                    }
                )
                if r["downstream"]:
                    queue.append(r["downstream"])
        for work in extra:
            targets[ident(work)].append({"reason": "added", "family": family})
        return targets

    def stakeholder(self, work, reasons):
        owner = self.owner(work)
        live = bool(owner["owner"] and owner["lease"] > self.now)
        actor = owner["owner"] if live else None
        return {
            "work": work,
            "owner": actor,
            "channel": owner["channel"],
            "generation": owner["generation"],
            "why": reasons,
            "localCheck": actor == self.actor,
            "certainty": "confirmed" if any(r["reason"] == "consumed" for r in reasons) else "possible",
            "route": "send" if live and owner["channel"] else "coordinator",
        }

    def queue(self, actor, op, args, object_id):
        if not self.policy.get("workspace"):
            return
        key = "pm-" + opaque()
        self.q(
            "INSERT INTO #outbox VALUES(?,?,?,?,?,'queued',NULL)", key, actor, op, canonical(args), object_id
        )

    def report_change(
        self,
        family,
        edition,
        kind,
        properties,
        summary,
        *,
        extra=(),
        material=True,
        proposal=None,
        sender=None,
        opening=None,
    ):
        source = self.one("SELECT * FROM #families WHERE family=?", family)
        change = opaque()
        author = sender or self.actor
        self.q(
            """INSERT INTO #changes(change,family,edition,previous,kind,properties,author,summary,time,
                  material,proposal) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            change,
            family,
            edition,
            source["head"],
            kind,
            canonical(properties),
            author,
            label(summary, 1000),
            self.now,
            int(material),
            proposal,
        )
        row = self.one("SELECT * FROM #changes WHERE change=?", change)
        if proposal:
            self.q("UPDATE #proposals SET status='published',publication=? WHERE id=?", change, proposal)
            self.q("UPDATE #contacts SET change=? WHERE change=?", change, proposal)
        self.q("UPDATE #families SET serial=? WHERE family=?", row["serial"], family)
        self.changed()
        stakeholders = []
        if material:
            for work, reasons in self.preview(family, properties, extra).items():
                stakeholders.append(self.notify(row, work, reasons, opening))
            self.queue(
                author,
                "recordWorkChange",
                {"kind": kind, "summary": summary, "contractRefs": [family], "severity": "advisory"},
                change,
            )
        return {
            "change": change,
            "serial": row["serial"],
            "stakeholders": stakeholders,
            "coverage": "authorized registered dependencies only",
        }

    def notify(self, change, work, reasons, opening=None):
        recipient = self.stakeholder(work, reasons)
        gen, owner = recipient["generation"], recipient["owner"]
        old = self.q(
            "SELECT * FROM #contacts WHERE change=? AND work=? AND generation=?", change["change"], work, gen
        ).fetchone()
        if old:
            initial = self.q(
                "SELECT request FROM #requests WHERE exchange=? ORDER BY rowid LIMIT 1", old["exchange"]
            ).fetchone()
            return {
                **recipient,
                "exchange": old["exchange"],
                "state": old["state"],
                "request": initial[0] if initial else None,
            }
        exchange = opaque()
        producer = change["author"]
        state = "open" if owner and recipient["channel"] else "unassigned" if not owner else "unroutable"
        if owner == producer:
            state = "local"
        self.q(
            """INSERT INTO #contacts(exchange,change,work,producer,recipient,generation,channel,reasons,state)
                  VALUES(?,?,?,?,?,?,?,?,?)""",
            exchange,
            change["change"],
            work,
            producer,
            owner,
            gen,
            recipient["channel"],
            canonical(reasons),
            state,
        )
        result = {**recipient, "exchange": exchange, "state": state}
        if state == "open":
            route = self.route(exchange, system=True)
            certainty = recipient["certainty"]
            message = (
                f"Workspace notice. {certainty.capitalize()} dependency on {change['family']}. "
                f"{change['summary']} Review {work} with the producer."
            )
            result.update(self.post(route, producer if opening else "workspace", opening or message, ask=owner))
        return result

    def route(self, exchange, system=False):
        row = self.one("SELECT * FROM #contacts WHERE exchange=?", ident(exchange))
        require(system or visible(self.a, row), "UNAVAILABLE")
        assignment = self.owner(row["work"])
        require(
            assignment["generation"] == row["generation"]
            and assignment["owner"] == row["recipient"]
            and assignment["lease"] > self.now
            and row["channel"],
            "FENCED",
        )
        return row

    def post(self, route, author, content, *, ask=None, parent=None, existing=None, modules=None):
        msg = opaque()
        request = existing
        text = label(content, 1800)
        if ask:
            request = opaque()
            modules = modules if modules is not None else json.loads(self.owner(route["work"])["modules"])
            self.q(
                "INSERT INTO #requests VALUES(?,?,?,?,?,?,?,0,NULL,NULL,NULL)",
                request,
                route["exchange"],
                ask,
                canonical(modules),
                self.now,
                self.policy["intervalMs"],
                self.now + self.policy["windowMs"],
            )
            self.q("INSERT INTO #pings(ping,request,slot,due) VALUES(?,?,0,?)", opaque(), request, self.now)
        self.q(
            """INSERT INTO #messages(message,exchange,request,parent,author,content,created)
                  VALUES(?,?,?,?,?,?,?)""",
            msg,
            route["exchange"],
            request,
            parent,
            author,
            text,
            self.now,
        )
        if author == route["producer"]:
            self.q(
                "UPDATE #contacts SET first_contact=coalesce(first_contact,?) WHERE exchange=?",
                self.now,
                route["exchange"],
            )
        self.queue(
            author,
            "postMessage",
            {"problemId": route["channel"], "content": f"[{route['exchange']} / {msg}] {text}"},
            msg,
        )
        self.changed()
        return {
            "message": msg,
            "request": request,
            "remote": "queued" if self.policy.get("workspace") else "local",
        }

    def send(self, p):
        fields(p, "exchange message", "reply question modules disposition")
        route = self.route(p["exchange"])
        require(self.actor in (route["producer"], route["recipient"]), "UNAVAILABLE")
        target = route["recipient"] if self.actor == route["producer"] else route["producer"]
        parent = p.get("reply")
        if parent:
            self.seen(parent, route, p.get("disposition"), p["message"])
        require("disposition" not in p or parent)
        request = None
        ask = p.get("question", False)
        require(type(ask) is bool)
        if not parent and not ask and self.actor == route["producer"] and route["first_contact"] is None:
            request = self.one(
                "SELECT request FROM #requests WHERE exchange=? ORDER BY created,rowid LIMIT 1",
                route["exchange"],
            )["request"]
        modules = None
        if ask and self.actor == route["recipient"]:
            modules = [ident(m) for m in bounded(p.get("modules", []), 16)]
        return self.post(
            route,
            self.actor,
            p["message"],
            ask=target if ask else None,
            parent=parent,
            existing=request,
            modules=modules,
        )

    def seen(self, request, route, disposition=None, reply=None):
        req = self.one(
            """SELECT * FROM #requests WHERE request=? AND exchange=? AND recipient=?
                        AND replaced IS NULL""",
            ident(request),
            route["exchange"],
            self.actor,
        )
        if disposition is not None:
            require(disposition in {"not_applicable", "accepted", "disputed", "stay_pinned", "follow_up"})
            require(reply and self.actor == route["recipient"])
            self.q(
                "UPDATE #contacts SET disposition=?,state=? WHERE exchange=?",
                disposition,
                (
                    "disputed"
                    if disposition == "disputed"
                    else "open" if disposition == "follow_up" else "reviewed"
                ),
                route["exchange"],
            )
        self.q(
            "UPDATE #requests SET seen=coalesce(seen,?),replied=coalesce(replied,?) WHERE request=?",
            self.now,
            self.now if reply else None,
            request,
        )
        self.changed()
        return {"request": request, "seen": req["seen"] or self.now}

    def acknowledge(self, p):
        fields(p, "request")
        row = self.one(
            "SELECT exchange FROM #requests WHERE request=? AND recipient=?", ident(p["request"]), self.actor
        )
        route = self.route(row["exchange"])
        receipt = self.seen(p["request"], route)
        return {**self.post(route, self.actor, "Seen.", parent=p["request"]), **receipt}

    def confirm(self, p):
        fields(p, "exchange terms", "ruling")
        route = self.route(p["exchange"])
        terms = label(p["terms"], 1200)
        ruling = p.get("ruling") is True and self.coordinator
        require(ruling or self.actor in (route["producer"], route["recipient"]))
        self.q("INSERT OR IGNORE INTO #agreements VALUES(?,?,?,?)", p["exchange"], self.actor, terms, self.now)
        actors = {
            r[0]
            for r in self.q("SELECT actor FROM #agreements WHERE exchange=? AND terms=?", p["exchange"], terms)
        }
        agreed = ruling or {route["recipient"], route["producer"]} <= actors
        if agreed:
            self.q("UPDATE #contacts SET state='agreed', confirmation=? WHERE exchange=?", terms, p["exchange"])
        return {
            **self.post(route, self.actor, ("Ruling. " if ruling else "Proposed terms. ") + terms),
            "agreed": agreed,
        }

    def channel(self, p):
        fields(p, "exchange")
        route = self.route(p["exchange"])
        messages = [
            dict(r)
            for r in self.q(
                "SELECT * FROM #messages WHERE exchange=? ORDER BY position LIMIT 101", route["exchange"]
            )
        ]
        requests = [
            dict(r)
            for r in self.q(
                "SELECT * FROM #requests WHERE exchange=? ORDER BY created LIMIT 101", route["exchange"]
            )
        ]
        return {
            "channel": route["channel"],
            "messages": messages[:100],
            "requests": requests[:100],
            "truncated": max(len(messages), len(requests)) > 100,
            "decision": route["confirmation"],
        }

    def contacts(self, p):
        fields(p, "", "work change")
        result = []
        for row in self.q(
            """SELECT c.*,ch.family,ch.edition,ch.summary,ch.time,ch.proposal,ch.kind FROM #contacts c
                          JOIN #changes ch USING(change) ORDER BY ch.serial,c.exchange"""
        ):
            if (
                not visible(self.a, row)
                or p.get("work", row["work"]) != row["work"]
                or p.get("change", row["change"]) != row["change"]
            ):
                continue
            state = row["state"]
            if state in {"open", "disputed"} and self.owner(row["work"])["lease"] <= self.now:
                state = "expired"
            result.append(
                {
                    **dict(row),
                    "state": state,
                    "reasons": json.loads(row["reasons"]),
                    "contactDelayMs": (
                        None
                        if row["first_contact"] is None or row["kind"] == "proposal"
                        else row["first_contact"] - row["time"]
                    ),
                }
            )
        return result

    def pending(self, p):
        fields(p, "session modules", "child")
        require(
            self.a.grant["session"] == p["session"] and self.a.grant.get("child") == p.get("child"),
            "UNAUTHENTICATED",
        )
        modules = set(ident(x) for x in bounded(p["modules"], 128))
        requests = []
        for row in self.q(
            """SELECT m.position,m.message,m.author,m.content,r.request,r.modules,c.channel
                         FROM #requests r JOIN #contacts c USING(exchange) JOIN #messages m USING(request)
                         JOIN #assignments a ON a.work=c.work
                         WHERE r.recipient=? AND r.replaced IS NULL AND r.seen IS NULL
                         AND a.generation=c.generation AND a.lease>? ORDER BY m.position""",
            self.actor,
            self.now,
        ):
            affected = json.loads(row["modules"])
            if set(affected).intersection(modules):
                requests.append(
                    {
                        "position": row["position"],
                        "author": row["author"],
                        "request": row["request"],
                        "channel": row["channel"],
                        "modules": affected,
                        "message": row["content"],
                    }
                )
        require(len(requests) <= 128, "INCOMPLETE")
        return requests

    def tick(self, p):
        fields(p, "", "consume")
        require(type(p.get("consume", False)) is bool)
        if p.get("consume"):
            require(self.a.grant["destination"] == "local", "UNAUTHENTICATED")
        result = []
        for request in self.q(
            """SELECT r.*,c.work,c.channel,c.generation FROM #requests r
                JOIN #contacts c USING(exchange) JOIN #assignments a ON a.work=c.work
                WHERE r.recipient=? AND r.replaced IS NULL AND r.seen IS NULL
                AND a.generation=c.generation AND a.lease>? ORDER BY r.created""",
            self.actor,
            self.now,
        ).fetchall():
            key = request["request"]
            slot = (self.now - request["created"]) // request["span"]
            if self.now < request["until_time"] and slot > request["last_slot"]:
                self.q(
                    "INSERT INTO #pings(ping,request,slot,due) VALUES(?,?,?,?)",
                    opaque(),
                    key,
                    slot,
                    request["created"] + slot * request["span"],
                )
                self.q("UPDATE #requests SET last_slot=? WHERE request=?", slot, key)
                self.a.touched.add("registry")
            ping = self.one("SELECT * FROM #pings WHERE request=? ORDER BY slot DESC LIMIT 1", key)
            if p.get("consume") and (ping["dispatched"] is not None or self.now >= request["until_time"]):
                continue
            if p.get("consume"):
                self.q("UPDATE #pings SET dispatched=? WHERE ping=?", self.now, ping["ping"])
                self.a.touched.add("registry")
            result.append(
                {
                    "request": key,
                    "exchange": request["exchange"],
                    "channel": request["channel"],
                    "timedOut": self.now >= request["until_time"],
                    "slot": ping["slot"],
                    "ping": ping["ping"],
                    "due": ping["due"],
                    "message": self.one(
                        "SELECT content FROM #messages WHERE request=? " "ORDER BY position DESC LIMIT 1", key
                    )["content"],
                }
            )
        return result

    def check(self, p):
        fields(p, "work")
        work = self.owner(p["work"], live=not self.coordinator)
        reports = []
        for ref in self.q("SELECT * FROM #refs WHERE work=? AND active=1", work["work"]).fetchall():
            family = self.one("SELECT * FROM #families WHERE family=?", ref["family"])
            reviewed = ref["reviewed"]
            updates = []
            blocked = False
            for row in self.q(
                "SELECT * FROM #changes WHERE family=? AND serial>? AND kind!='proposal' ORDER BY serial",
                ref["family"],
                reviewed,
            ).fetchall():
                affected = self.preview(row["family"], json.loads(row["properties"]))
                if row["material"] and ref["work"] in affected:
                    contact = self.notify(dict(row), ref["work"], affected[ref["work"]])
                    if contact["state"] not in {"reviewed", "agreed"}:
                        blocked = True
                    updates.append({"serial": row["serial"], "change": row["change"], **contact})
                if not blocked:
                    reviewed = row["serial"]
            self.q("UPDATE #refs SET checked=?,reviewed=? WHERE id=?", family["serial"], reviewed, ref["id"])
            self.a.touched.add("registry")
            reports.append(
                {
                    "xref": ref["id"],
                    "loaded": ref["edition"],
                    "available": family["head"],
                    "checked": family["serial"],
                    "reviewed": reviewed,
                    "updates": updates,
                }
            )
        return reports
