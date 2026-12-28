"""Admission and withdrawal for a single exact audience.

The shared service is local to this trust boundary. Standing releases commit
in the same transaction as the personal event, avoiding a second transport.
"""

import json
import subprocess
from pathlib import Path

from .validation import (
    CHUNK,
    bounded,
    canonical,
    digest,
    fields,
    ident,
    integer,
    label,
    opaque,
    representation,
    require,
    resource,
)

LAYOUT = """
CREATE TABLE streams(
  sid TEXT PRIMARY KEY, source TEXT UNIQUE, actor TEXT, host TEXT, child INTEGER,
  snapshot TEXT, run TEXT, task TEXT, capability TEXT, started INTEGER, closed INTEGER,
  next_pos INTEGER, epoch INTEGER, limited INTEGER DEFAULT 0);
CREATE TABLE receipts(
  id INTEGER PRIMARY KEY, sid TEXT REFERENCES streams, pos INTEGER, end_pos INTEGER,
  nonce TEXT, source TEXT UNIQUE, proof TEXT, ref TEXT UNIQUE,
  UNIQUE(sid,nonce), UNIQUE(sid,pos));
CREATE TABLE events(
  id INTEGER PRIMARY KEY REFERENCES receipts, ref TEXT UNIQUE, turn TEXT, step TEXT,
  action TEXT, call TEXT, kind TEXT, provenance TEXT, scope TEXT, epoch INTEGER,
  observed INTEGER, admitted INTEGER, expires INTEGER, fidelity TEXT, size INTEGER,
  checksum TEXT, data TEXT);
CREATE TABLE chunks(
  id INTEGER REFERENCES events ON DELETE CASCADE, part INTEGER, body BLOB NOT NULL,
  PRIMARY KEY(id,part));
CREATE TABLE edges(
  source TEXT REFERENCES events(ref) ON DELETE CASCADE, relation TEXT,
  target TEXT REFERENCES events(ref) ON DELETE CASCADE, PRIMARY KEY(source,relation,target));
CREATE INDEX reverse ON edges(target);
CREATE INDEX action_lookup ON events(action);
CREATE INDEX expires ON events(expires);
CREATE TABLE veto(ref TEXT PRIMARY KEY, reason TEXT);
CREATE TABLE importer(source TEXT PRIMARY KEY, cut INTEGER, head INTEGER, fence INTEGER, owner TEXT);
CREATE TABLE exposure(
  request TEXT PRIMARY KEY, fingerprint TEXT, packet TEXT, stage TEXT, epoch INTEGER, expires INTEGER);
CREATE VIRTUAL TABLE docs USING fts5(text,tokenize='unicode61');
INSERT INTO docs(docs,rank) VALUES('secure-delete',1);
"""
PROVENANCE = {
    "observer": {
        "start",
        "end",
        "resume",
        "reset",
        "message",
        "open",
        "proposal",
        "attempt",
        "gap",
        "timeout",
        "denial",
        "return",
        "stop",
    },
    "executor": {"dispatch", "error", "result", "test_result", "measurement", "binary", "gap"},
    "agent": {"claim", "observation", "challenge", "ground", "correction"},
    "custodian": {"curation"},
    "importer": {"journal"},
}
APPROVED = {
    "observer": "Host hook or approved launcher observation. No inference of execution.",
    "executor": "Independent witness for dispatch or result. Unknown host delivery.",
    "agent": "Agent declaration only.",
    "custodian": "Maintainer assertion.",
    "importer": "Authorized journal metadata only. No attribution of client receipt.",
}
LINKS = {"based_on", "observed_from", "responds_to", "derived_from", "contradicts", "supersedes"}
MAP = Path(__file__).resolve().parent.parent / "scripts/memory-map.mjs"


def mapping(auth, targets):
    """Use the bundled Decision Wiki resolver. Send no page text to the broker."""
    if not targets:
        return {}
    try:
        data = subprocess.run(
            ["node", str(MAP)],
            input=canonical(targets),
            cwd=auth.cwd,
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        )
        resolved = json.loads(data.stdout)
        stamp = auth.key("mapping", auth.grant["worktree"], auth.grant.get("snapshot"), resolved["revision"])[
            :16
        ]
        return {item["path"]: [f"{m}@{stamp}" for m in item["modules"]] for item in resolved["targets"]}
    except (subprocess.SubprocessError, ValueError, KeyError, OSError):
        return {}


def pointer(p, targets):
    fields(p, "resource property", "locator revision target")
    result = {"resource": resource(p["resource"]), "property": label(p["property"])}
    if "locator" in p:
        result["locator"] = label(p["locator"])
    if "revision" in p:
        result["revision"] = ident(p["revision"])
    if "target" in p:
        require(resource(p["target"]) in targets)
        result["target"] = p["target"]
    return result


def grounding(g, targets):
    fields(g, "status", "sources")
    status = g["status"]
    require(status in {"cited", "unknown", "none"})
    sources = [pointer(p, targets) for p in bounded(g.get("sources", []))]
    require((status == "cited") == bool(sources))
    return {"status": status, "sources": sources}


def fact(f):
    fields(f, "subject predicate value")
    return {"subject": ident(f["subject"]), "predicate": ident(f["predicate"]), "value": label(f["value"], 96)}


def prepare(auth, p, role, targets=None):
    """Typed metadata, distinct from opaque event bytes. Never preserve arbitrary input."""
    kind = p["kind"]
    require(kind in PROVENANCE[role] and kind in auth.grant["classes"], "UNAUTHENTICATED")
    common = "turn step call action observedAt sourceKey position ttlMs"
    extra = {
        "gap": "count",
        "proposal": "targets grounding",
        "open": "resource revision targets",
        "result": "result",
        "test_result": "result",
        "measurement": "fact family",
        "claim": "fact check terms evidence supersedes",
        "observation": "evidence",
        "correction": "evidence supersedes",
        "ground": "grounding supersedes",
        "challenge": "claim reason evidence",
        "curation": "targets pointer",
        "journal": "eventType",
    }
    fields(p, "kind", common + " " + extra.get(kind, "") + " text base64 fidelity")
    require(p.get("fidelity", "exact") in {"exact", "redacted", "truncated"})
    data, links = {}, []
    for key in ["turn", "step", "action", "call", "sourceKey"]:
        if key in p:
            ident(p[key])
    if kind in {"proposal", "ground", "dispatch", "result", "denial", "timeout", "error", "test_result"}:
        require("action" in p)
    if kind in {"open", "proposal", "curation"}:
        paths = [resource(t) for t in bounded(p.get("targets", []))]
        data["mapping"] = mapping(auth, paths)
        data["targets"] = paths
        targets = paths
    if kind == "open":
        data["resource"] = resource(p.get("resource"))
        if "revision" in p:
            data["revision"] = ident(p["revision"])
    if kind == "curation":
        data["pointer"] = pointer(p.get("pointer"), targets)
    if kind == "ground" or "grounding" in p:
        data["grounding"] = grounding(p.get("grounding"), targets)
    if kind in {"result", "test_result"}:
        require(p.get("result") in {"success", "failure", "unknown"})
        data["result"] = p["result"]
    if kind in {"claim", "measurement"}:
        data["fact"] = fact(p.get("fact"))
    if kind == "measurement":
        # Family assignment is a privileged executor assertion, never an agent assertion.
        data["root"] = auth.key("origin", ident(p.get("family")))
    if kind == "claim":
        data["check"] = label(p.get("check"), 192)
        data["terms"] = [ident(x) for x in bounded(p.get("terms", []), 3)]
    if kind == "challenge":
        data["reason"] = label(p.get("reason"), 160)
        links.append(("contradicts", p.get("claim")))
    if kind == "journal":
        data["eventType"] = ident(p.get("eventType"))
    if kind == "correction":
        require("supersedes" in p)
    if "supersedes" in p:
        links.append(("supersedes", p["supersedes"]))
    for ref in bounded(p.get("evidence", []), 16):
        if isinstance(ref, dict):
            fields(ref, "ref range")
            lo, hi = bounded(ref["range"], 2, 2)
            require(integer(hi) > integer(lo))
            data.setdefault("spans", {})[ref["ref"]] = [lo, hi]
            ref = ref["ref"]
        links.append(("based_on", ref))
    for relation, ref in links:
        require(relation in LINKS and isinstance(ref, str) and len(ref) < 256)
    require(len(set(links)) == len(links))
    return data, links


class Vault:
    def __init__(self, auth, schema):
        self.a, self.schema = auth, schema
        self.name = auth.attached[schema]
        self.incarnation, self.retention = auth.db.execute(
            "SELECT incarnation,retention FROM files WHERE name=?", (self.name,)
        ).fetchone()
        self.source = auth.key(self.name, auth.grant["source"])
        self.actor = auth.key(self.name, "actor", auth.actor)[:32]
        self.prefix = f"ucmem://local/{auth.project}/{self.name[:16]}/{self.incarnation}/e/"
        self.now = auth.clock()
        self.scope = auth.key(
            self.name,
            "scope",
            *(auth.grant.get(k) for k in ("task", "snapshot", "run", "environment", "toolVersion")),
            auth.policy["validator"],
        )

    def sql(self, statement, *values):
        return self.a.db.execute(statement.replace("#", self.schema + "."), values)

    def mark(self):
        self.a.touched.add(self.schema)

    def lens(self, key, value):
        return self.a.key(self.name, key, value)[:24] if value is not None else None

    def stream(self, role, create=False):
        current = self.sql("SELECT * FROM #streams WHERE source=?", self.source).fetchone()
        if current is not None or not create:
            return current
        g = self.a.grant
        self.mark()
        self.sql(
            """INSERT INTO #streams(sid,source,actor,host,child,snapshot,run,task,
                 capability,started,next_pos,epoch) VALUES(?,?,?,?,?,?,?,?,?,?,1,1)""",
            opaque(),
            self.source,
            self.actor,
            g["host"],
            int("child" in g),
            self.lens("snapshot", g.get("snapshot")),
            self.lens("run", g.get("run")),
            self.lens("task", g.get("task")),
            APPROVED[role],
            self.now,
        )
        return self.stream(role)

    def get(self, ref):
        require(isinstance(ref, str) and ref.startswith(self.prefix), "UNAVAILABLE")
        row = self.sql(
            """SELECT e.*,r.sid,r.source,r.pos,r.end_pos FROM #events e JOIN #receipts r
                       USING(id) WHERE e.ref=? AND e.expires>?""",
            ref,
            self.now,
        ).fetchone()
        require(row is not None, "UNAVAILABLE")
        return row

    def bytes(self, row):
        require(row["size"] is not None, "INCOMPLETE")
        parts = []
        for idx, chunk in self.sql("SELECT part,body FROM #chunks WHERE id=? ORDER BY part", row["id"]):
            require(idx == len(parts) and len(chunk) == min(CHUNK, row["size"] - idx * CHUNK), "INCOMPLETE")
            parts.append(chunk)
        data = b"".join(parts)
        require(len(data) == row["size"] and digest(data) == row["checksum"], "INCOMPLETE")
        return data

    def action(self, p):
        return self.lens("action", [self.source, p["action"]]) if "action" in p else None

    def native(self, kind, source_key):
        return self.a.key(self.source, kind, source_key)

    def replay(self, nonce, source, proof):
        previous = self.sql(
            """SELECT r.*,e.expires FROM #receipts r LEFT JOIN #events e USING(id)
            WHERE r.source=? OR (r.nonce=? AND r.sid IN (SELECT sid FROM #streams WHERE source=?))""",
            source,
            nonce,
            self.source,
        ).fetchall()
        if not previous:
            return None
        require(len(previous) == 1, "KEY_REUSED")
        row = previous[0]
        require(row["proof"] and row["expires"] and self.now < row["expires"], "UNAVAILABLE")
        require(row["source"] == source and row["proof"] == proof, "KEY_REUSED")
        return {"ref": row["ref"], "position": row["pos"], "replayed": True}

    def append(self, p, nonce, role, *, imported=None, translated=None, expiry=None, witness=None):
        """No SQL mutation is committed here. The caller owns the full transaction."""
        require(isinstance(p, dict) and p.get("kind") in PROVENANCE[role], "INVALID")
        kind = p["kind"]
        if translated is None:
            self.a.writer(role)
        require(kind in self.a.grant["classes"], "UNAUTHENTICATED")
        source = imported or self.native(kind, p.get("sourceKey", nonce))
        operation = self.a.key(self.source, nonce)
        body, fidelity = representation(p, self.a.grant, "bodies" in self.a.enabled)
        logical = {k: v for k, v in p.items() if k not in {"text", "base64"}}
        proof = self.a.key(source, role, logical, fidelity, witness, digest(body) if body is not None else None)
        previous = self.replay(operation, source, proof)
        if previous:
            return previous
        denied = self.a.db.execute(
            "SELECT 1 FROM denials WHERE name=? AND source=?", (self.name, source)
        ).fetchone()
        require(not denied, "UNAVAILABLE")
        action = self.action(p)
        required = None
        if kind == "ground" and translated is None:
            # The agent may see only the opaque action_ref in a native session.
            # It cannot attach declarations to another actor's or child's call.
            stream = self.stream(role)
            require(stream, "UNAVAILABLE")
            matches = self.sql(
                """SELECT e.* FROM #events e JOIN #receipts r USING(id)
                         WHERE kind='proposal' AND r.sid=? AND action IN (?,?)""",
                stream["sid"],
                action,
                p.get("action"),
            ).fetchall()
            require(len(matches) == 1, "UNAVAILABLE")
            required = matches[0]
            action = required["action"]
        if kind == "proposal":
            require(
                not self.sql("SELECT 1 FROM #events WHERE action=? AND kind='proposal'", action).fetchone(),
                "KEY_REUSED",
            )
        if translated is None:
            data, links = prepare(
                self.a, p, role, json.loads(required["data"]).get("targets", []) if required else None
            )
        else:
            require(self.schema == "team" and expiry is not None)
            data, links = translated
        content_allowed = "bodies" in self.a.enabled and kind in self.a.grant["bodies"]
        if kind in {"claim", "challenge", "correction", "ground", "curation", "observation"}:
            require(content_allowed and fidelity not in {"withheld", "oversize"}, "UNSUPPORTED")
        if not content_allowed and kind != "journal":
            data = {}
            links = []
        if witness is not None:
            data["witness"] = witness
        elif translated is not None and "witness" in translated[0]:
            data["witness"] = translated[0]["witness"]
        if "parentCall" in data.get("witness", {}):
            data["witness"]["parentCall"] = self.lens("call", data["witness"]["parentCall"])
        if required:
            links.append(("observed_from", required["ref"]))
            old = self.sql(
                """SELECT ref FROM #events WHERE action=? AND kind IN ('ground','proposal')
                AND json_type(data,'$.grounding') IS NOT NULL ORDER BY id DESC LIMIT 1""",
                action,
            ).fetchone()
            require((old[0] if old else None) == p.get("supersedes"), "FENCED")
        for relation, target in links:
            prior = self.get(target)
            span = data.get("spans", {}).get(target)
            if span:
                require(prior["size"] is not None and span[1] <= prior["size"])
            if relation == "contradicts":
                require(prior["kind"] == "claim" and prior["scope"] == self.scope)
            if relation == "supersedes":
                require(prior["sid"] == self.stream(role, True)["sid"], "UNAVAILABLE")
                require(
                    prior["kind"] in {"ground", "proposal"}
                    if kind == "ground"
                    else prior["kind"] in ({"observation", "correction"} if kind == "correction" else {"claim"})
                )
            if relation == "based_on" and prior["scope"] != self.scope:
                data["historical"] = True

        s = self.stream(role, True)
        if kind == "end":
            require(
                not self.a.db.execute(
                    "SELECT 1 FROM pending WHERE lease=? AND expires>?", (self.source, self.now)
                ).fetchone(),
                "INCOMPLETE",
            )
        require(not s["closed"] or kind == "resume", "FENCED")
        pos = integer(p.get("position", s["next_pos"]), 1)
        require(s["next_pos"] == pos, "RESYNC")
        end = pos + (integer(p.get("count"), 1, 10_000) - 1 if kind == "gap" else 0)
        observed = integer(p.get("observedAt", self.now))
        expiry = min(
            expiry or 2**53 - 1,
            self.now + self.a.policy["retentionMs"],
            self.now + integer(p.get("ttlMs", self.a.policy["retentionMs"]), 1),
        )
        require(expiry > self.now, "UNAVAILABLE")
        total, used = self.sql("SELECT count(*),coalesce(sum(size),0) FROM #events").fetchone()
        if total >= self.a.policy["events"] or used + len(body or b"") > self.a.policy["bytes"]:
            require(total < self.a.policy["events"] + 128, "LIMIT")
            body, fidelity, data, links = None, "quota", {}, []
        # The executor origin is already keyed per project. Apply the audience
        # alias once, after publication, so the same origin cannot multiply.
        if "root" in data and self.schema == "team":
            data["root"] = self.lens("origin", data["root"])
        if "targets" in data:
            # Paths are unnecessary for the shared view. Use destination-local handles.
            if self.schema == "team":
                data["mapping"] = {self.lens("file", k): v for k, v in data["mapping"].items()}
                data["targets"] = [self.lens("file", k) for k in data["targets"]]
        if self.schema == "team":
            for pointer_data in data.get("grounding", {}).get("sources", []) + (
                [data["pointer"]] if "pointer" in data else []
            ):
                if "target" in pointer_data:
                    pointer_data["target"] = self.lens("file", pointer_data["target"])
        ref = self.prefix + opaque() + "/r1"
        self.mark()
        event_id = self.sql(
            """INSERT INTO #receipts(sid,pos,end_pos,nonce,source,proof,ref)
            VALUES(?,?,?,?,?,?,?)""",
            s["sid"],
            pos,
            end,
            operation,
            source,
            proof,
            ref,
        ).lastrowid
        epoch = s["epoch"] + int(kind == "reset")
        self.sql(
            "INSERT INTO #events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            event_id,
            ref,
            self.lens("turn", [self.source, p.get("turn", nonce)]),
            self.lens("step", p.get("step")),
            action,
            self.lens("call", p.get("call")),
            kind,
            role,
            self.scope,
            epoch,
            observed,
            self.now,
            expiry,
            fidelity,
            len(body) if body is not None else None,
            digest(body) if body is not None else None,
            canonical(data),
        )
        if body is not None:
            for start in range(0, len(body), CHUNK):
                self.sql(
                    "INSERT INTO #chunks VALUES(?,?,?)", event_id, start // CHUNK, body[start : start + CHUNK]
                )
            if fidelity != "binary":
                self.sql("INSERT INTO #docs(rowid,text) VALUES(?,?)", event_id, body.decode())
        for relation, target in links:
            self.sql("INSERT INTO #edges VALUES(?,?,?)", ref, relation, target)
            if relation in {"contradicts", "supersedes"}:
                self.disable(target, "questioned" if relation == "contradicts" else "superseded")
        if "fact" in data:
            self.compare_facts(kind, ref, data)
        incomplete = int(
            kind == "gap" or "witness" in data or fidelity in {"quota", "oversize", "withheld", "truncated"}
        )
        self.sql(
            """UPDATE #streams SET next_pos=?,epoch=?,closed=?,limited=max(limited,?)
                 WHERE sid=?""",
            end + 1,
            epoch,
            self.now if kind == "end" else None,
            incomplete,
            s["sid"],
        )
        return {
            "ref": ref,
            "position": pos,
            "fidelity": fidelity,
            "warning": "capacity" if used + len(body or b"") >= 0.8 * self.a.policy["bytes"] else None,
        }

    def disable(self, target, reason):
        # Keep durable negative evidence even when the challenge is expired.
        self.sql(
            """INSERT INTO #veto(ref,reason) VALUES(?,?)
                 ON CONFLICT(ref) DO UPDATE SET reason=excluded.reason""",
            target,
            reason,
        )
        self.sql(
            """WITH RECURSIVE affected(ref) AS (
                   SELECT ? UNION SELECT e.source FROM #edges e JOIN affected ON e.target=affected.ref
                   WHERE e.relation IN ('derived_from','based_on','observed_from'))
                  INSERT OR IGNORE INTO #veto SELECT ref,'stale' FROM affected WHERE ref<>?""",
            target,
            target,
        )

    def compare_facts(self, kind, ref, data):
        fact_data = data["fact"]
        other = "measurement" if kind == "claim" else "claim"
        for row in self.sql(
            """SELECT ref,data FROM #events WHERE kind=? AND scope=? AND expires>?
                             AND json_extract(data,'$.fact.subject')=?
                             AND json_extract(data,'$.fact.predicate')=?""",
            other,
            self.scope,
            self.now,
            fact_data["subject"],
            fact_data["predicate"],
        ):
            if json.loads(row["data"])["fact"]["value"] != fact_data["value"]:
                self.disable(ref if kind == "claim" else row["ref"], "refuted")

    def withdraw(self, ref):
        require(isinstance(ref, str) and ref.startswith(self.prefix), "UNAVAILABLE")
        row = self.sql("SELECT source FROM #receipts WHERE ref=?", ref).fetchone()
        require(row, "UNAVAILABLE")
        doomed = self.sql(
            """WITH RECURSIVE closure(ref) AS (
               SELECT ? UNION SELECT source FROM #edges JOIN closure ON target=closure.ref
               WHERE relation IN ('based_on','derived_from','observed_from'))
               SELECT e.id,e.ref,r.source,r.sid FROM closure c JOIN #events e ON e.ref=c.ref
               JOIN #receipts r ON r.id=e.id""",
            ref,
        ).fetchall()
        self.mark()
        for event_id, event_ref, source, sid in doomed:
            self.a.db.execute("INSERT OR IGNORE INTO denials VALUES(?,?)", (self.name, source))
            self.sql("DELETE FROM #docs WHERE rowid=?", event_id)
            self.sql("DELETE FROM #events WHERE id=?", event_id)
            self.sql("UPDATE #receipts SET proof=NULL WHERE id=?", event_id)
            self.sql("UPDATE #streams SET limited=1 WHERE sid=?", sid)
        self.a.db.execute("UPDATE files SET retention=retention+1 WHERE name=?", (self.name,))
        self.retention += 1
        self.sql("DELETE FROM #exposure")
        return [r["ref"] for r in doomed]

    def expire(self):
        expired = self.sql("SELECT ref FROM #events WHERE expires<=?", self.now).fetchall()
        for row in expired:
            self.withdraw(row["ref"])
        earliest = self.sql("SELECT min(expires) FROM #events").fetchone()[0]
        if earliest:
            self.a.expires = min(self.a.expires, earliest)
        return len(expired)
