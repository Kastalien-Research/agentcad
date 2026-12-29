"""Project-local append-only editions and conditional acceptance service."""

import base64
import json
from pathlib import Path

from .exchange import Exchange
from .validation import (
    MAX_BODY,
    Fault,
    bounded,
    canonical,
    digest,
    fields,
    ident,
    integer,
    label,
    opaque,
    require,
    unpack,
)

LAYOUT = Path(__file__).with_name("registry.sql").read_text()

COMMANDS = {
    "assign",
    "xref",
    "send",
    "acknowledge",
    "confirm",
    "checkReferences",
    "family",
    "stageEdition",
    "publish",
    "withdrawEdition",
    "requireFix",
    "seal",
    "adopt",
    "restart",
    "attestConsumption",
    "verifyOutput",
    "commitAcceptance",
    "probe",
    "bridgeReceipt",
    "testPair",
    "signal",
    "transferProducer",
    "queueIntent",
    "propose",
    "cancelProposal",
}
READS = {
    "pending",
    "inbox",
    "channel",
    "contacts",
    "previewImpact",
    "inspect",
    "compare",
    "resolve",
    "manifest",
    "bridgeQueue",
    "routeStatus",
    "families",
}
ROLE = {
    "assign": {"coordinator"},
    "xref": {"observer", "participant", "coordinator"},
    "family": {"coordinator"},
    "stageEdition": {"publisher"},
    "publish": {"publisher"},
    "withdrawEdition": {"publisher"},
    "requireFix": {"publisher"},
    "probe": {"observer", "coordinator"},
    "signal": {"publisher"},
    "propose": {"publisher"},
    "cancelProposal": {"publisher"},
    "transferProducer": {"coordinator"},
    "bridgeReceipt": {"bridge"},
    "queueIntent": {"bridge"},
    "bridgeQueue": {"bridge"},
    "routeStatus": {"bridge", "coordinator"},
    "attestConsumption": {"executor"},
    "verifyOutput": {"verifier"},
    "testPair": {"verifier"},
    "pending": {"participant", "publisher"},
    "commitAcceptance": {"coordinator"},
}


def allowed(a, op):
    return "coordination" in a.enabled and bool(
        a.roles
        & ROLE.get(
            op,
            (
                {"participant", "publisher", "coordinator", "verifier", "executor"}
                if op in READS
                else {"participant", "publisher", "coordinator"}
            ),
        )
    )


def artifact_file(root, rel):
    path = Path(root) / rel
    require(path.resolve(strict=True) == path and path.is_file() and path.is_relative_to(root), "UNAVAILABLE")
    with path.open("rb") as handle:
        body = handle.read(MAX_BODY + 1)
    require(len(body) <= MAX_BODY, "LIMIT")
    return body


def descriptor(row):
    return {
        "family": row["family"],
        "edition": row["edition"],
        "digest": row["digest"],
        "size": len(row["artifact"]),
        "depends": json.loads(row["dependencies"]),
        "publication": row["published"],
    }


class Registry(Exchange):
    def execute(self, op, p, nonce):
        require(allowed(self.a, op), "UNAUTHENTICATED")
        bound = self.a.key(self.actor, self.a.grant["source"], nonce)
        fingerprint = digest(canonical([op, p]))
        if op in COMMANDS:
            prev = self.q("SELECT * FROM #operations WHERE actor=? AND key=?", self.actor, bound).fetchone()
            if prev:
                require(prev["hash"] == fingerprint, "KEY_REUSED")
                return {"replayed": True, "receipt": json.loads(prev["response"])}
        handler = {
            "xref": "dependency",
            "inbox": "tick",
            "previewImpact": "preview_impact",
            "checkReferences": "check",
            "withdrawEdition": "withdraw_edition",
            "stageEdition": "stage",
            "requireFix": "required",
            "attestConsumption": "load",
            "verifyOutput": "verification",
            "commitAcceptance": "accept",
            "testPair": "pair",
            "bridgeQueue": "outbox",
            "bridgeReceipt": "remote",
            "routeStatus": "status",
            "transferProducer": "transfer",
            "queueIntent": "intent",
            "cancelProposal": "cancel_proposal",
        }.get(op, op)
        result = getattr(self, handler)(p)
        if op in COMMANDS:
            self.a.touched.add("registry")
            self.q("INSERT INTO #operations VALUES(?,?,?,?)", self.actor, bound, fingerprint, canonical(result))
        return result

    def revision(self):
        return self.q("SELECT revision FROM #authority").fetchone()[0]

    def family(self, p):
        fields(p, "family owner suite", "file")
        fid = ident(p["family"])
        path = p.get("file")
        if path:
            require(path in self.a.grant.get("files", []), "UNAVAILABLE")
        self.q(
            """INSERT INTO #families(family,owner,suite,serial,pinned_file,tree)
                  VALUES(?,?,?,0,?,?)""",
            fid,
            ident(p["owner"]),
            ident(p["suite"]),
            path,
            self.a.grant["worktree"][0] if path else None,
        )
        self.changed()
        return {"family": fid, "serial": 0}

    def families(self, p):
        fields(p)
        return [dict(r) for r in self.q("SELECT family,owner,suite,serial,head,required FROM #families")]

    def owned(self, fid):
        return self.one("SELECT * FROM #families WHERE family=? AND owner=?", ident(fid), self.actor)

    def edition(self, edition, *, staged=False):
        row = self.one("SELECT * FROM #editions WHERE edition=?", ident(edition))
        require(staged or row["published"] is not None, "UNAVAILABLE")
        require(row["withdrawn"] is None, "WITHDRAWN")
        require(digest(row["artifact"]) == row["digest"], "INCOMPLETE")
        return row

    def stage(self, p):
        fields(p, "family edition dependencies semantics vectors", "artifact base64")
        fid = self.owned(p["family"])["family"]
        edition = ident(p["edition"])
        require(("artifact" in p) != ("base64" in p))
        body = label(p["artifact"], MAX_BODY).encode() if "artifact" in p else unpack(p["base64"])
        deps = sorted(ident(e) for e in bounded(p["dependencies"]))
        require(len(deps) == len(set(deps)))
        for d in deps:
            require(self.edition(d)["family"] != fid, "MIXED_PINS")
        vectors = [label(t, 512) for t in bounded(p["vectors"], min_count=1)]
        self.q(
            "INSERT INTO #editions VALUES(?,?,?,?,?,?,?,?,NULL,NULL)",
            edition,
            fid,
            digest(body),
            body,
            canonical(deps),
            label(p["semantics"], 512),
            canonical(vectors),
            self.now,
        )
        self.changed()
        return descriptor(self.edition(edition, staged=True))

    def preview_impact(self, p):
        fields(p, "family properties", "extra")
        self.owned(p["family"])
        targets = self.preview(
            p["family"], [label(x) for x in bounded(p["properties"], min_count=1)], bounded(p.get("extra", []))
        )
        return {
            "stakeholders": [self.stakeholder(work, reasons) for work, reasons in targets.items()],
            "preview": True,
            "coverage": "authorized registered dependencies only",
        }

    def propose(self, p):
        """Reach out before publication. This has no effect on the visible head or family cut."""
        fields(p, "edition serial properties summary opening", "extra")
        edition = self.edition(p["edition"], staged=True)
        family = self.owned(edition["family"])
        require(family["serial"] == integer(p["serial"]), "HEAD_MOVED")
        properties = [label(x) for x in bounded(p["properties"], min_count=1)]
        extra = bounded(p.get("extra", []))
        plan = opaque()
        self.q(
            """INSERT INTO #changes(change,family,edition,previous,kind,properties,author,
                  summary,time,material) VALUES(?,?,?,?,'proposal',?,?,?,?,0)""",
            plan,
            family["family"],
            p["edition"],
            family["head"],
            canonical(properties),
            self.actor,
            label(p["summary"], 1000),
            self.now,
        )
        self.q("INSERT INTO #proposals VALUES(?,?,?,'open',NULL)", plan, p["serial"], canonical(extra))
        change = self.one("SELECT * FROM #changes WHERE change=?", plan)
        opening = label(p["opening"], 1800)
        recipients = [
            self.notify(change, work, reasons, opening)
            for work, reasons in self.preview(family["family"], properties, extra).items()
        ]
        self.changed()
        return {"proposal": plan, "stakeholders": recipients, "published": False}

    def cancel_proposal(self, p):
        fields(p, "proposal reason")
        plan = self.one(
            """SELECT ch.* FROM #changes ch JOIN #proposals p ON p.id=ch.change
                         WHERE p.id=? AND p.status='open' AND ch.author=?""",
            ident(p["proposal"]),
            self.actor,
        )
        self.owned(plan["family"])
        reason = label(p["reason"], 1000)
        for row in self.q(
            """SELECT c.*,a.lease FROM #contacts c JOIN #assignments a USING(work)
                          WHERE c.change=? AND c.generation=a.generation""",
            plan["change"],
        ).fetchall():
            if row["channel"] and row["lease"] > self.now and row["recipient"]:
                self.post(row, self.actor, "Proposal cancelled. " + reason)
            self.q("UPDATE #requests SET replaced=? WHERE exchange=?", self.now, row["exchange"])
            self.q("UPDATE #contacts SET state='abandoned' WHERE exchange=?", row["exchange"])
        self.q("UPDATE #proposals SET status='abandoned' WHERE id=?", plan["change"])
        self.changed()
        return {"cancelled": True}

    def publish(self, p):
        fields(p, "edition serial properties summary", "opening extra material proposal")
        edition = self.edition(p["edition"], staged=True)
        family = self.owned(edition["family"])
        require(family["serial"] == integer(p["serial"]), "HEAD_MOVED")
        require(type(p.get("material", True)) is bool)
        self.closure([edition], allow_staged=True)
        if "proposal" in p:
            require(p.get("material", True) and "opening" not in p)
            plan = self.one(
                """SELECT * FROM #proposals p JOIN #changes ch ON p.id=ch.change
                             WHERE p.id=? AND p.status='open' AND ch.author=?""",
                ident(p["proposal"]),
                self.actor,
            )
            require(
                plan["expected"] == p["serial"]
                and plan["edition"] == edition["edition"]
                and plan["summary"] == p["summary"]
                and plan["properties"] == canonical(p["properties"])
                and plan["extra"] == canonical(p.get("extra", [])),
                "PLAN_MISMATCH",
            )
        report = self.report_change(
            family["family"],
            edition["edition"],
            "publication",
            [label(x) for x in bounded(p["properties"], min_count=1)],
            p["summary"],
            material=p.get("material", True),
            opening=p.get("opening"),
            extra=bounded(p.get("extra", [])),
            proposal=p.get("proposal"),
        )
        self.q(
            "UPDATE #families SET head=?,last_digest=? WHERE family=?",
            edition["edition"],
            edition["digest"],
            family["family"],
        )
        self.q(
            "UPDATE #editions SET published=coalesce(published,?) WHERE edition=?",
            report["change"],
            edition["edition"],
        )
        return report

    def signal(self, p):
        fields(p, "family properties summary", "extra opening")
        source = self.owned(p["family"])
        return self.report_change(
            source["family"],
            source["head"],
            "correction",
            [label(x) for x in bounded(p["properties"], min_count=1)],
            p["summary"],
            extra=bounded(p.get("extra", [])),
            opening=p.get("opening"),
        )

    def probe(self, p):
        fields(p, "", "family")
        findings = []
        for family in self.q("SELECT * FROM #families WHERE pinned_file IS NOT NULL").fetchall():
            if p.get("family", family["family"]) != family["family"]:
                continue
            try:
                observed = digest(artifact_file(family["tree"], family["pinned_file"]))
            except (OSError, Fault):
                observed = "unavailable"
            if family["last_digest"] != observed:
                result = self.report_change(
                    family["family"],
                    family["head"],
                    "draft",
                    ["*"],
                    "Tracked input drift requires comparison. No edition was adopted.",
                    sender=family["owner"],
                )
                self.q("UPDATE #families SET last_digest=? WHERE family=?", observed, family["family"])
                findings.append(result)
        return {"findings": findings, "coverage": "sampled current files only. Intermediate bytes unknown."}

    def withdraw_edition(self, p):
        fields(p, "edition reason")
        row = self.edition(p["edition"])
        self.owned(row["family"])
        self.q("UPDATE #editions SET withdrawn=? WHERE edition=?", self.now, p["edition"])
        return self.report_change(row["family"], p["edition"], "withdrawal", ["*"], p["reason"])

    def required(self, p):
        fields(p, "edition reason")
        row = self.edition(p["edition"])
        self.owned(row["family"])
        self.q("UPDATE #families SET required=? WHERE family=?", p["edition"], row["family"])
        return self.report_change(row["family"], p["edition"], "required", ["*"], p["reason"])

    def inspect(self, p):
        fields(p, "edition")
        row = self.edition(p["edition"])
        return {
            **descriptor(row),
            "artifact": base64.b64encode(row["artifact"]).decode(),
            "vectors": json.loads(row["vectors"]),
            "semantics": row["semantics"],
        }

    def pair(self, p):
        fields(p, "producer consumer suite evidence passed")
        self.edition(p["producer"])
        self.edition(p["consumer"])
        require(type(p["passed"]) is bool)
        self.q(
            "INSERT INTO #pairs VALUES(?,?,?,?,?)",
            p["producer"],
            p["consumer"],
            ident(p["suite"]),
            label(p["evidence"]),
            p["passed"],
        )
        self.changed()
        return {"recorded": True}

    def compare(self, p):
        fields(p, "before after")
        before, after = self.inspect({"edition": p["before"]}), self.inspect({"edition": p["after"]})
        evidence = [
            dict(r)
            for r in self.q(
                """SELECT * FROM #pairs WHERE
                    (producer=? AND consumer=?) OR (producer=? AND consumer=?)""",
                p["before"],
                p["after"],
                p["after"],
                p["before"],
            )
        ]
        return {
            "before": before,
            "after": after,
            "changed": [k for k in before if before[k] != after[k]],
            "pairTests": evidence,
            "untested": "unknown",
            "adopted": False,
        }

    def closure(self, initial, allow_staged=False):
        selected, stack = {}, set()

        def add(row, root=False):
            family, edition = row["family"], row["edition"]
            require(edition not in stack and len(stack) < 64, "MIXED_PINS")
            if family in selected:
                require(selected[family]["edition"] == edition, "MIXED_PINS")
                return
            require(row["published"] or (allow_staged and root), "UNAVAILABLE")
            selected[family] = descriptor(row)
            stack.add(edition)
            for dep in selected[family]["depends"]:
                add(self.edition(dep))
            stack.remove(edition)

        for row in initial:
            add(row, True)
        return [selected[k] for k in sorted(selected)]

    def resolve(self, p):
        fields(p, "roots")
        initial = []
        for root in bounded(p["roots"], min_count=1):
            fields(root, "family", "serial edition")
            require(("edition" in root) != ("serial" in root))
            family = self.one("SELECT * FROM #families WHERE family=?", ident(root["family"]))
            if "serial" in root:
                require(integer(root["serial"]) == family["serial"], "HEAD_MOVED")
            edition = self.edition(root.get("edition", family["head"]))
            require(edition["family"] == root["family"])
            initial.append(edition)
        pins = self.closure(initial)
        self.assert_live(pins)
        return {"pins": pins, "registryCut": self.revision()}

    def assert_live(self, pins):
        for pin in pins:
            row = self.edition(pin["edition"])
            require(descriptor(row) == pin, "FENCED")
            family = self.one("SELECT * FROM #families WHERE family=?", pin["family"])
            require(not family["required"] or family["required"] == row["edition"], "REQUIRED_FIX")
            if family["pinned_file"]:
                try:
                    observed = digest(artifact_file(family["tree"], family["pinned_file"]))
                except OSError:
                    raise Fault("INCOMPLETE") from None
                require(observed == row["digest"], "DRIFT")

    def seal(self, p):
        fields(p, "roots work", "parent")
        work = self.owner(p["work"], live=True)
        snapshot = self.a.grant.get("snapshot")
        require(snapshot, "INCOMPLETE")
        existing = self.q("SELECT run FROM #active WHERE work=?", work["work"]).fetchone()
        require((existing[0] if existing else None) == p.get("parent"), "FENCED")
        run = opaque()
        plan = self.resolve({"roots": p["roots"]})
        manifest = {
            "format": "uc.run/1",
            "project": self.a.project,
            "run": run,
            "parent": p.get("parent"),
            "work": p["work"],
            "root": p["roots"],
            "owner": self.actor,
            "assignment": work["generation"],
            "snapshot": snapshot,
            "tree": self.a.key(self.a.grant["worktree"]),
            "policy": self.a.meta["epoch"],
            **plan,
        }
        value = canonical(manifest)
        self.q(
            "INSERT INTO #runs VALUES(?,?,?,?,?,?,'sealed')",
            run,
            p["work"],
            self.actor,
            p.get("parent"),
            value,
            digest(value),
        )
        for pin in plan["pins"]:
            self.dependency(
                {
                    "work": p["work"],
                    "family": pin["family"],
                    "property": "*",
                    "edition": pin["edition"],
                    "relation": "intent",
                    "run": run,
                },
                True,
            )
        self.changed()
        return {
            "manifest": manifest,
            "digest": digest(value),
            "contractRefs": [x["family"] for x in plan["pins"]],
        }

    def manifest(self, p):
        fields(p, "run")
        row = self.one("SELECT * FROM #runs WHERE run=?", ident(p["run"]))
        require(digest(row["manifest"]) == row["digest"], "FENCED")
        return {"manifest": json.loads(row["manifest"]), "digest": row["digest"], "status": row["status"]}

    def check_owner(self, m):
        assignment = self.owner(m["work"])
        require(
            assignment["generation"] == m["assignment"]
            and assignment["owner"] == m["owner"]
            and assignment["lease"] > self.now,
            "FENCED",
        )
        self.a.expires = min(self.a.expires, assignment["lease"])

    def adopt(self, p):
        fields(p, "run generation")
        bundle = self.manifest({"run": p["run"]})
        m = bundle["manifest"]
        self.owner(m["work"], live=True)
        self.check_owner(m)
        require(m["tree"] == self.a.key(self.a.grant["worktree"]), "FENCED")
        require(bundle["status"] == "sealed" and m["snapshot"] == self.a.grant.get("snapshot"), "FENCED")
        self.assert_live(m["pins"])
        old = self.q("SELECT * FROM #active WHERE work=?", m["work"]).fetchone()
        require(
            integer(p["generation"]) == (old["generation"] if old else 0)
            and m["parent"] == (old["run"] if old else None),
            "FENCED",
        )
        changed = {x["family"] for x in m["pins"]}
        if old:
            prior = self.manifest({"run": old["run"]})["manifest"]
            unchanged = [x["family"] for x in m["pins"] if x in prior["pins"]]
            changed.difference_update(unchanged)
            changed.update(x["family"] for x in prior["pins"] if x not in m["pins"])
            self.q("UPDATE #runs SET status='historical' WHERE run=?", old["run"])
            self.q("UPDATE #refs SET active=0 WHERE run=?", old["run"])
        self.q("UPDATE #runs SET status='active' WHERE run=?", p["run"])
        self.q(
            """INSERT INTO #active VALUES(?,?,?,1) ON CONFLICT(work) DO UPDATE SET
                  run=excluded.run,generation=excluded.generation,attempt=1""",
            m["work"],
            p["run"],
            p["generation"] + 1,
        )
        self.changed()
        return {
            "run": p["run"],
            "generation": p["generation"] + 1,
            "attempt": 1,
            "recheck": sorted(changed),
            "reuse": "new verifier attestation required",
        }

    def active(self, p):
        row = self.one("SELECT * FROM #active WHERE run=?", ident(p["run"]))
        require(
            row["generation"] == integer(p["generation"]) and row["attempt"] == integer(p["attempt"]), "FENCED"
        )
        bundle = self.manifest({"run": p["run"]})
        require(bundle["status"] == "active" and bundle["digest"] == p["digest"], "FENCED")
        self.check_owner(bundle["manifest"])
        self.assert_live(bundle["manifest"]["pins"])
        return bundle["manifest"]

    def restart(self, p):
        fields(p, "run generation attempt digest")
        m = self.active(p)
        self.owner(m["work"], live=True)
        self.q("UPDATE #active SET attempt=attempt+1 WHERE run=?", p["run"])
        self.changed()
        return {"run": p["run"], "attempt": p["attempt"] + 1, "generation": p["generation"]}

    def load(self, p):
        fields(p, "run generation attempt digest observed")
        m = self.active(p)
        self.owner(m["work"], live=True)
        require(self.a.grant.get("run") == p["run"] and self.a.grant["snapshot"] == m["snapshot"], "FENCED")
        require(m["tree"] == self.a.key(self.a.grant["worktree"]), "FENCED")
        expected = {x["edition"]: x["digest"] for x in m["pins"]}
        require(p["observed"] == expected, "MIXED_PINS")
        key = opaque()
        self.q(
            "INSERT INTO #loads VALUES(?,?,?,?,?,?,?,?)",
            key,
            p["run"],
            p["attempt"],
            p["generation"],
            self.actor,
            p["digest"],
            canonical(expected),
            self.now,
        )
        for pin in m["pins"]:
            self.dependency(
                {
                    "work": m["work"],
                    "family": pin["family"],
                    "edition": pin["edition"],
                    "property": "*",
                    "relation": "consumed",
                    "run": p["run"],
                },
                True,
            )
        self.changed()
        return {"load": key}

    def live(self):
        run = self.a.grant.get("run")
        if not run:
            return False
        try:
            active = self.one("SELECT * FROM #active WHERE run=?", run)
            bundle = self.manifest({"run": run})
            m = bundle["manifest"]
            self.owner(m["work"], live=True)
            self.check_owner(m)
            self.assert_live(m["pins"])
            self.one(
                "SELECT id FROM #loads WHERE run=? AND actor=? AND attempt=? AND generation=?",
                run,
                self.actor,
                active["attempt"],
                active["generation"],
            )
            return (
                m["snapshot"] == self.a.grant.get("snapshot")
                and m["tree"] == self.a.key(self.a.grant["worktree"])
                and self.a.grant.get("task") == m["work"]
            )
        except Fault:
            return False

    def verify_file(self, p):
        require(p["file"] in self.a.grant.get("files", []), "UNAVAILABLE")
        body = artifact_file(self.a.grant["worktree"][0], p["file"])
        require(digest(body) == p["artifactDigest"], "DRIFT")

    def verification(self, p):
        fields(p, "run generation attempt digest load file artifactDigest target suites governance impacts")
        m = self.active(p)
        owner = self.owner(m["work"])
        load = self.one(
            "SELECT * FROM #loads WHERE id=? AND run=? AND generation=? AND attempt=?",
            p["load"],
            p["run"],
            p["generation"],
            p["attempt"],
        )
        require(owner["lease"] > self.now and load["actor"] == owner["owner"], "FENCED")
        require(self.actor != owner["owner"], "UNAUTHENTICATED")
        required = {
            self.one("SELECT suite FROM #families WHERE family=?", x["family"])["suite"] for x in m["pins"]
        }
        require(
            isinstance(p["suites"], dict)
            and set(p["suites"]) == required
            and all(label(v) for v in p["suites"].values()),
            "INCOMPLETE",
        )
        for key in ("governance", "impacts", "target"):
            label(p[key])
        self.verify_file(p)
        require(
            not self.q(
                """SELECT 1 FROM #contacts WHERE work=? AND state NOT IN
                              ('reviewed','agreed','transferred','abandoned') LIMIT 1""",
                m["work"],
            ).fetchone(),
            "INCOMPLETE",
        )
        key = opaque()
        proof = {
            **p,
            "policy": self.a.meta["epoch"],
            "owner": owner["owner"],
            "artifactTree": self.a.key(self.a.grant["worktree"]),
            "assignment": owner["generation"],
            "grant": self.a.token,
        }
        self.q(
            "INSERT INTO #verification VALUES(?,?,?,?,?,?,?,?)",
            key,
            p["run"],
            p["generation"],
            p["attempt"],
            self.actor,
            canonical(proof),
            self.revision(),
            self.now + 30_000,
        )
        return {"verification": key, "expires": self.now + 30_000}

    def accept(self, p):
        fields(p, "verification")
        record = self.one("SELECT * FROM #verification WHERE id=?", ident(p["verification"]))
        proof = json.loads(record["proof"])
        require(
            record["deadline"] > self.now
            and proof["policy"] == self.a.meta["epoch"]
            and record["revision"] == self.revision(),
            "FENCED",
        )
        require(
            self.q(
                "SELECT 1 FROM grants WHERE token=? AND active=1 AND expires>?", proof["grant"], self.now
            ).fetchone(),
            "FENCED",
        )
        m = self.active(proof)
        assignment = self.owner(m["work"])
        require(assignment["generation"] == proof["assignment"] and assignment["lease"] > self.now, "FENCED")
        require(proof["artifactTree"] == self.a.key(self.a.grant["worktree"]), "FENCED")
        self.verify_file(proof)
        key = opaque()
        evidence = {
            "version": 1,
            "runId": proof["run"],
            "digest": proof["digest"],
            "artifact": proof["artifactDigest"],
            "verification": record["id"],
            "acceptance": key,
        }
        self.q("INSERT INTO #acceptance VALUES(?,?,?,?)", key, record["id"], self.now, canonical(evidence))
        self.changed()
        return {"contractEvidence": evidence}

    def transfer(self, p):
        fields(p, "exchange successor")
        row = self.route(p["exchange"])
        successor = ident(p["successor"])
        self.q("UPDATE #contacts SET producer=? WHERE exchange=?", successor, p["exchange"])
        for pending in self.q(
            """SELECT * FROM #requests WHERE exchange=? AND recipient=? AND seen IS NULL
                              AND replaced IS NULL""",
            p["exchange"],
            row["producer"],
        ).fetchall():
            self.q("UPDATE #requests SET replaced=? WHERE request=?", self.now, pending["request"])
            self.post(
                row,
                "workspace",
                "Outstanding review transferred. Inspect the channel.",
                ask=successor,
                modules=json.loads(pending["modules"]),
            )
        self.changed()
        return {"producer": successor}

    def outbox(self, p):
        fields(p)
        require(self.policy.get("workspace") and self.a.grant.get("hubAgent"), "UNAVAILABLE")
        actor = "workspace" if self.a.grant["hubAgent"] == self.policy["bridge"] else self.actor
        items = []
        for row in self.q(
            "SELECT * FROM #outbox WHERE actor=? AND state='queued' ORDER BY rowid LIMIT 32", actor
        ):
            args = json.loads(row["arguments"])
            recipient = None
            if row["operation"] == "postMessage":
                exchange = self.one("SELECT exchange FROM #messages WHERE message=?", row["object"])
                route = self.route(exchange["exchange"], system=True)
                recipient = route["recipient"]
            elif row["operation"] == "declareWorkIntent":
                owner = self.owner(row["object"], live=True)
                require(owner["channel"] == args["problemId"], "FENCED")
                recipient = owner["owner"]
            expected = None
            if recipient:
                mappings = {
                    json.loads(r[0]).get("hubAgent")
                    for r in self.q(
                        "SELECT binding FROM grants WHERE principal=? AND active=1 AND expires>?",
                        recipient,
                        self.now,
                    )
                }
                mappings.discard(None)
                require(len(mappings) == 1, "FENCED")
                expected = mappings.pop()
            args["agentId"] = self.a.grant["hubAgent"]
            args["workspaceId"] = self.policy["workspace"]
            args["command"] = {"id": row["id"]}
            if "teamRun" in self.a.grant:
                args["command"]["teamRunId"] = self.a.grant["teamRun"]
            items.append({"operation": row["operation"], "args": args, "id": row["id"], "expected": expected})
        return items

    def intent(self, p):
        """The host explicitly authorizes replacement of this actor's live Hub declaration."""
        import datetime as dt

        fields(p, "work replace", "readScopes writeScopes assumptionIds")
        require(p["replace"] is True and self.policy.get("workspace"), "UNSUPPORTED")
        assignment = self.owner(p["work"], live=True)
        require(assignment["channel"], "UNAVAILABLE")
        refs = sorted(
            {r["family"] for r in self.q("SELECT family FROM #refs WHERE work=? AND active=1", p["work"])}
        )
        args = {
            "problemId": assignment["channel"],
            "contractRefs": refs,
            "leaseUntil": dt.datetime.fromtimestamp(assignment["lease"] / 1000, dt.timezone.utc).isoformat(),
        }
        for key in ("readScopes", "writeScopes", "assumptionIds"):
            args[key] = [label(scope) for scope in bounded(p.get(key, []))]
        self.queue(self.actor, "declareWorkIntent", args, p["work"])
        return {"queued": True, "contractRefs": refs}

    def remote(self, p):
        fields(p, "id remote", "impacts")
        row = next((r for r in self.outbox({}) if r["id"] == p["id"]), None)
        require(row, "FENCED")
        if row["operation"] == "declareWorkIntent":
            require(
                p["remote"] == "int:" + row["args"]["agentId"] + ":" + row["args"]["problemId"], "INCOMPLETE"
            )
        else:
            kind = "msg:" if row["operation"] == "postMessage" else "chg:"
            require(p["remote"] == kind + p["id"], "INCOMPLETE")
        if row["operation"] == "recordWorkChange":
            for impact in bounded(p.get("impacts", []), 128):
                fields(impact, "impactId changeId targetProblemId targetAgentId targetIntentGeneration")
                require(
                    impact["changeId"] == p["remote"]
                    and impact["impactId"].startswith("imp:" + p["remote"] + ":")
                )
                self.q(
                    """UPDATE #contacts SET impact=? WHERE channel=? AND change=(
                          SELECT object FROM #outbox WHERE id=?) AND recipient IN (
                          SELECT principal FROM grants WHERE json_extract(binding,'$.hubAgent')=? AND active=1)""",
                    canonical(impact),
                    impact["targetProblemId"],
                    p["id"],
                    impact["targetAgentId"],
                )
        self.q("UPDATE #outbox SET remote=?,state='stored' WHERE id=?", p["remote"], p["id"])
        self.q(
            "UPDATE #messages SET hub=? WHERE message=(SELECT object FROM #outbox WHERE id=?)",
            p["remote"],
            p["id"],
        )
        return {"stored": p["remote"]}

    def status(self, p):
        fields(p)
        return [
            dict(r)
            for r in self.q(
                "SELECT id,operation,object,state,remote FROM #outbox WHERE actor=? OR ?",
                self.actor,
                int(self.coordinator),
            )
        ]
