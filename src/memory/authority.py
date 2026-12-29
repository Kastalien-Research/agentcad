"""Trusted local service. Callers provide an enrollment and credential out of band."""

from pathlib import Path
import os
import secrets
import sqlite3

from common import (
    BASE,
    DAY,
    OPERATIONS,
    SCHEMA,
    Fault,
    array,
    connect,
    decode,
    digest,
    encode,
    fields,
    ident,
    integer,
    label,
    mac,
    now,
    operation,
    require,
    save_key,
    uid,
)

FEATURES = {
    "capture",
    "read",
    "team",
    "publish",
    "bodies",
    "history",
    "sql",
    "state",
    "evidence",
    "tools",
    "assembly",
    "exposure",
    "registry",
    "import",
    "topics",
}
ROLES = {
    "read",
    "capture",
    "report",
    "publisher",
    "operator",
    "verify",
    "host",
    "importer",
    "review",
    "relay",
    "owner",
    "witness",
}


def directory(project):
    fields(project, "id root worktree file", "mapping wiki")
    base = Path(project["file"]).resolve().parent / "project-memory-v1"
    require(Path(project["file"]).is_file() and Path(project["root"]).is_absolute(), "UNAUTHENTICATED")
    require(
        not base.is_symlink()
        and not base.is_relative_to(Path(project["root"]))
        and not base.is_relative_to(Path(project["worktree"])),
        "UNAUTHENTICATED",
    )
    return base


def initialize(project, params):
    fields(params, optional="features reminders")
    root = directory(project)
    features = array(params.get("features", []))
    require(set(features) <= FEATURES)
    timing = params.get("reminders")
    if timing is not None:
        fields(timing, "intervalMs windowMs")
        interval = integer(timing["intervalMs"], 100, DAY)
        integer(timing["windowMs"], interval, 30 * DAY)
    root.mkdir(mode=0o700)
    (root / "keys").mkdir(mode=0o700)
    db = connect(root / "review.sqlite", create=True)
    try:
        db.executescript((BASE / "authority.sql").read_text())
        for script in ("contracts.sql", "policy.sql"):
            db.executescript((BASE / script).read_text())
        authority = uid()
        db.execute(
            "INSERT INTO identity VALUES (?,?,?,?,1,?,?)",
            (
                project["id"],
                project["root"],
                authority,
                secrets.token_bytes(32),
                encode(features),
                encode(timing) if timing else None,
            ),
        )
        credential = secrets.token_hex(32)
        db.execute(
            "INSERT INTO grants VALUES(?,?,?,?,NULL,NULL,?,?,1)",
            (uid(), digest(credential), "administrator", '["admin"]', now() + 365 * DAY, "local"),
        )
        save_key(root / "keys" / "admin", credential)
        if timing:
            save_key(root / "review.enabled", authority)
        return {"admin": str(root / "keys" / "admin"), "authority": authority}
    finally:
        db.close()


class Broker:
    def __init__(self, project, token, clock=now):
        self.project = project
        self.root = directory(project)
        st = self.root.stat()
        require(st.st_uid == os.getuid() and st.st_mode & 0o077 == 0, "UNAUTHENTICATED")
        self.db = connect(self.root / "review.sqlite")
        self.clock = clock
        self.credential = digest(require(token, "UNAUTHENTICATED"))
        self.vault = None
        self.attached = False

    def close(self):
        self.db.close()

    def sql(self, statement, *params):
        return self.db.execute(statement, params)

    def row(self, statement, *params):
        row = self.sql(statement, *params).fetchone()
        return dict(row) if row is not None else None

    def rows(self, statement, *params):
        return [dict(row) for row in self.sql(statement, *params)]

    def one(self, statement, *params):
        return require(self.row(statement, *params), "UNAVAILABLE")

    def authenticate(self):
        self.identity = require(
            self.row(
                "SELECT * FROM identity WHERE project=? AND root=?",
                self.project["id"],
                self.project["root"],
            ),
            "UNAUTHENTICATED",
        )
        require(self.sql("PRAGMA user_version").fetchone()[0] == 1, "UNSUPPORTED")
        self.now = self.clock()
        self.grant = require(
            self.row(
                "SELECT * FROM grants WHERE credential=? AND enabled=1 AND expires>?",
                self.credential,
                self.now,
            ),
            "UNAUTHENTICATED",
        )
        self.roles = set(decode(self.grant["roles"]))
        self.actor = self.grant["actor"]
        self.session = None
        if self.grant["sid"]:
            self.session = require(
                self.row(
                    "SELECT * FROM sessions WHERE sid=? AND actor=? AND active=1 AND expires>? AND worktree=?",
                    self.grant["sid"],
                    self.actor,
                    self.now,
                    self.project["worktree"],
                ),
                "UNAUTHENTICATED",
            )
            self.scope = decode(self.session["scope"])
        self.features = set(decode(self.identity["features"]))
        if self.identity["reminders"]:
            self.features.add("review")
            self.timing = decode(self.identity["reminders"])
        self.key = self.identity["secret"]

    def enabled(self, spec):
        role, feature, _, archive, *_ = spec
        return (
            (role is None or self.roles.intersection(role.split()))
            and (not feature or feature in self.features)
            and (not archive or self.grant["audience"])
        )

    def call(self, request):
        fields(request, "schema requestId op params", "view")
        require(request["schema"] == SCHEMA, "UNSUPPORTED")
        self.request = ident(request["requestId"])
        self.op = ident(request["op"])
        self.view = request.get("view")
        self.authenticate()
        spec = OPERATIONS.get(self.op)
        require(spec and self.enabled(spec), "UNSUPPORTED")
        role, feature, mutation, archive, needed, extra, fn = spec
        p = fields(request["params"], needed, extra)
        try:
            if archive:
                from storage import attach

                attach(self)
            self.db.execute("BEGIN IMMEDIATE" if mutation else "BEGIN")
            self.authenticate()
            require(self.enabled(spec), "UNSUPPORTED")
            if archive:
                from storage import authorize

                authorize(self)
            signature = mac(self.key, [self.op, p])
            if self.op == "tick":
                # Interval deduplication lives in pings. Never accumulate a
                # new durable receipt for every idle foreground poll.
                payload = {"receipt": fn(self, p)}
            elif mutation:
                prior = self.row(
                    "SELECT * FROM receipts WHERE issuer=? AND request=?", self.grant["id"], self.request
                )
                if prior:
                    require(prior["result"] and prior["expires"] > self.now, "UNAVAILABLE")
                    require(prior["signature"] == signature, "KEY_REUSED")
                    result = decode(prior["result"])
                else:
                    result = fn(self, p)
                    self.sql(
                        "INSERT INTO receipts VALUES(?,?,?,?,?)",
                        self.grant["id"],
                        self.request,
                        signature,
                        encode(result),
                        self.now + 7 * DAY,
                    )
                payload = {"receipt": result}
            else:
                payload = fn(self, p)
                if "items" not in payload:
                    payload = {"items": [payload]}
            require(self.grant["expires"] > self.clock(), "REAUTHORIZE")
            if self.session:
                require(self.session["expires"] > self.clock(), "REAUTHORIZE")
            if self.vault:
                require(self.valid_until > self.clock(), "STALE_VIEW")
            response = dict(
                schema=SCHEMA,
                requestId=self.request,
                view=None,
                asOf=self.now,
                coverage="open",
                truncated=False,
                warnings=[],
            )
            response.update(payload)
            self.db.commit()
            return response
        except Exception:
            self.db.rollback()
            raise
        finally:
            # A failed check immediately after ATTACH can occur before an
            # adapter recorded its alias. Inspect the actual connection.
            if archive:
                attached = {row["name"] for row in self.db.execute("PRAGMA database_list")}
                for alias in ("repair", "peer", "archive"):
                    if alias in attached:
                        self.db.execute(f"DETACH {alias}")
                self.repair = self.peer = self.vault = None
                self.attached = False


@operation("capabilities", None, optional="major require", mutation=False)
def capabilities(b, p):
    require(p.get("major", 1) == 1, "UNSUPPORTED")
    available = sorted(k for k, spec in OPERATIONS.items() if b.enabled(spec))
    require(set(array(p.get("require", []))) <= set(available), "UNSUPPORTED")
    return {
        "schema": SCHEMA,
        "operations": available,
        "page": 50,
        "bytes": 65536,
        "dialect": "bounded-select/1" if "query" in available else None,
        "host": b.session and b.session["host"],
        "destination": b.grant["destination"],
        "grounding": "inline or explicit" if "ground" in available else "unsupported",
        "observation": "cooperating host only",
        "modelBoundary": "unknown",
    }


@operation("configure", "admin", "features")
def configure(b, p):
    features = array(p["features"])
    require(set(features) <= FEATURES)
    b.sql("UPDATE identity SET epoch=epoch+1,features=?", encode(features))
    return {"features": features}


@operation("bind", "admin", "actor host session expires", "child scope")
def bind(b, p):
    host = p["host"]
    require(host in {"codex", "claude", "executor", "service", "hub"})
    actor, session = ident(p["actor"]), ident(p["session"])
    require(actor not in {"workspace", "administrator"})
    child = ident(p["child"]) if p.get("child") else ""
    sid = uid()
    scope = fields(p.get("scope", {}), optional="task run tree environment tool validator attempt manifest")
    for item in scope.values():
        ident(item)
    b.sql(
        "INSERT INTO sessions(sid,actor,host,session,child,worktree,expires,scope) VALUES(?,?,?,?,?,?,?,?)",
        sid,
        actor,
        host,
        session,
        child,
        b.project["worktree"],
        integer(p["expires"], b.now + 1),
        encode(scope),
    )
    return {"sid": sid, "actor": actor}


@operation("grant", "admin", "sid roles expires destination", "audience")
def grant(b, p):
    roles = set(array(p["roles"]))
    require(roles and roles <= ROLES)
    session = b.one("SELECT * FROM sessions WHERE sid=? AND active=1", ident(p["sid"]))
    destination = p["destination"]
    require(destination in {"local", "host", "model"})
    audience = p.get("audience")
    if audience is not None:
        vault = b.one("SELECT * FROM vaults WHERE name=?", ident(audience))
        require(vault["owner"] in (session["actor"], None), "UNAVAILABLE")
    expiration = integer(p["expires"], b.now + 1, session["expires"])
    if destination == "model":
        require(roles <= {"read", "report", "review", "publisher"})
    gid = uid()
    token = secrets.token_hex(32)
    b.sql(
        "INSERT INTO grants VALUES(?,?,?,?,?,?,?,?,1)",
        gid,
        digest(token),
        session["actor"],
        encode(sorted(roles)),
        session["sid"],
        audience,
        expiration,
        destination,
    )
    if audience:
        b.sql("INSERT INTO writer_fences VALUES(?,?)", gid, vault["incarnation"])
    save_key(b.root / "keys" / gid, token)
    return {"id": gid, "credentialFile": str(b.root / "keys" / gid)}


@operation("revoke", "admin", "grant")
def revoke(b, p):
    require(
        b.sql(
            "UPDATE grants SET enabled=0 WHERE id=? AND roles!=?", ident(p["grant"]), '["admin"]'
        ).rowcount,
        "UNAVAILABLE",
    )
    return {"revoked": p["grant"]}


@operation("detach", "admin", "sid")
def detach(b, p):
    require(b.sql("UPDATE sessions SET active=0 WHERE sid=?", ident(p["sid"])).rowcount, "UNAVAILABLE")
    return {"detached": p["sid"]}


@operation("checkReceipt", None, "id", mutation=False)
def check_receipt(b, p):
    row = b.one(
        "SELECT expires,result FROM receipts WHERE issuer=? AND request=?", b.grant["id"], ident(p["id"])
    )
    require(row["expires"] > b.now and row["result"], "UNAVAILABLE")
    # Never return the effects or data of a previously authorized operation here.
    return {"committed": True, "id": p["id"]}
