"""Owner administration and live authority. The agent API cannot grant capabilities.

All committed files live on one local volume. SQLite's multi-database rollback
journal commits the independent control watermark and vault writes together.
Backups of a vault alone cannot roll authority, suppression or a cut backward.
"""

import contextlib
import json
import os
import secrets
import sqlite3
import subprocess
import time
from pathlib import Path

from .validation import (
    SCHEMA,
    bounded,
    canonical,
    digest,
    fields,
    ident,
    integer,
    keyed,
    opaque,
    require,
    resource,
)

SWITCHES = {
    "capture",
    "bodies",
    "publish",
    "team",
    "sql",
    "derive",
    "inject",
    "evidence",
    "tools",
    "moduleRank",
    "observe",
    "coordination",
    "journal",
    "model",
    "pending",
}
ROLES = {
    "reader",
    "agent",
    "observer",
    "executor",
    "importer",
    "custodian",
    "binary",
    "coordinator",
    "participant",
    "publisher",
    "verifier",
    "bridge",
    "host",
}
KINDS = {
    "start",
    "end",
    "resume",
    "reset",
    "message",
    "open",
    "proposal",
    "dispatch",
    "denial",
    "timeout",
    "error",
    "result",
    "test_result",
    "measurement",
    "binary",
    "gap",
    "ground",
    "observation",
    "claim",
    "challenge",
    "curation",
    "journal",
    "correction",
    "attempt",
    "return",
    "stop",
}
CONTROL = """
CREATE TABLE metadata(project TEXT, anchor TEXT, secret TEXT, policy TEXT, epoch INTEGER);
CREATE TABLE grants(token TEXT PRIMARY KEY, principal TEXT, binding TEXT, expires INTEGER, active INTEGER);
CREATE TABLE writers(source TEXT, role TEXT, token TEXT, generation INTEGER, PRIMARY KEY(source,role));
CREATE TABLE pending(id TEXT PRIMARY KEY, lease TEXT, epoch INTEGER, expires INTEGER, profile TEXT);
CREATE TABLE files(name TEXT PRIMARY KEY, incarnation TEXT, revision INTEGER, retention INTEGER);
CREATE TABLE denials(name TEXT, source TEXT, PRIMARY KEY(name,source));
CREATE TABLE copies(origin TEXT, ref TEXT, destination TEXT, copy TEXT,
                    PRIMARY KEY(origin,ref,destination));
"""


def millis():
    return time.time_ns() // 1_000_000


def path_id(path):
    path = Path(path).resolve(strict=True)
    stat = path.stat()
    return [str(path), stat.st_dev, stat.st_ino]


def git(root, *args):
    return (
        subprocess.check_output(
            ["git", "-C", str(root), *args],
            stderr=subprocess.DEVNULL,
            timeout=2,
            env={"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull},
        )
        .decode()
        .rstrip("\n")
    )


def checkout(path):
    """Resolve only an explicit worktree, never infer an enrollment from origin."""
    tree = Path(path).resolve(strict=True)
    require(tree.is_dir())
    try:
        common, top = git(
            tree, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"
        ).split("\n")
        tree = Path(top).resolve(strict=True)
        root = Path(common).resolve(strict=True)
        marker = root / "unicomplex-id"
    except subprocess.CalledProcessError:
        root, marker = tree, tree / ".claude/state/unicomplex-id"
    require(not marker.is_symlink(), "FENCED")
    enrollment = ident(marker.read_text().strip()) if marker.exists() else None
    return {"anchor": [path_id(root), enrollment], "tree": path_id(tree)}


def private(path):
    stat = path.stat()
    require(not path.is_symlink() and stat.st_uid == os.getuid() and not stat.st_mode & 0o077, "FENCED")


def connect(path):
    private(path)
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0.35, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("PRAGMA busy_timeout=350")
    configure(db, "main")
    require(
        db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        and db.execute("PRAGMA trusted_schema").fetchone()[0] == 0,
        "FENCED",
    )
    return db


def configure(db, schema):
    # schema is an internal enum, never a wire argument.
    require(schema in {"main", "local", "team", "registry"})
    require(db.execute(f"PRAGMA {schema}.journal_mode=DELETE").fetchone()[0] == "delete", "FENCED")
    db.execute(f"PRAGMA {schema}.synchronous=FULL")
    require(db.execute(f"PRAGMA {schema}.secure_delete=ON").fetchone()[0] == 1, "FENCED")


def policy_spec(policy):
    fields(
        policy,
        "",
        "enabled retentionMs bytes events intervalMs windowMs validator catalog tools "
        "workspace bridge startAfter sourceEpoch",
    )
    enabled = set(bounded(policy.get("enabled", [])))
    require(enabled <= SWITCHES)
    data = {
        "enabled": sorted(enabled),
        "retentionMs": integer(policy.get("retentionMs", 30 * 86_400_000), 1),
        "bytes": integer(policy.get("bytes", 64 << 20), 1, 1 << 32),
        "events": integer(policy.get("events", 100_000), 1, 10_000_000),
        "validator": ident(policy.get("validator", "measurement-v1")),
    }
    if "coordination" in enabled:
        data["intervalMs"] = integer(policy.get("intervalMs"), 100, 86_400_000)
        data["windowMs"] = integer(policy.get("windowMs"), data["intervalMs"], 7 * 86_400_000)
    if "journal" in enabled:
        data["startAfter"] = integer(policy.get("startAfter"))
        data["sourceEpoch"] = ident(policy.get("sourceEpoch"))
    if "workspace" in policy:
        data["workspace"] = ident(policy["workspace"])
        data["bridge"] = ident(policy["bridge"])
    if "tools" in enabled:
        data["catalog"] = ident(policy.get("catalog"))
        tools = bounded(policy.get("tools"), 256)
        for item in tools:
            fields(item, "name description tags schema")
            ident(item["name"])
            ident(item["schema"])
            require(isinstance(item["description"], str) and len(item["description"]) <= 256)
            for tag in bounded(item["tags"]):
                ident(tag)
        require(len({t["name"] for t in tools}) == len(tools))
        data["tools"] = tools
    return data


def initialize(directory, root, policy):
    state = Path(directory).resolve()
    project = checkout(root)
    require(
        not state.is_relative_to(project["tree"][0])
        and not any((p / ".git").exists() for p in (state, *state.parents)),
        "FENCED",
    )
    state.mkdir(mode=0o700, exist_ok=False)
    (state / "control.db").touch(mode=0o600, exist_ok=False)
    with contextlib.closing(connect(state / "control.db")) as db:
        db.executescript(CONTROL)
        ref = opaque()
        db.execute(
            "INSERT INTO metadata VALUES(?,?,?,?,1)",
            (ref, canonical(project["anchor"]), secrets.token_hex(32), canonical(policy_spec(policy))),
        )
    return ref


def admin(directory, op, p):
    """Owner-only CLI. This endpoint is deliberately absent from the socket."""
    state = Path(directory).resolve(strict=True)
    private(state)
    with contextlib.closing(connect(state / "control.db")) as db, db:
        db.execute("BEGIN IMMEDIATE")
        meta = db.execute("SELECT * FROM metadata").fetchone()
        if op == "policy":
            db.execute("UPDATE metadata SET policy=?,epoch=epoch+1", (canonical(policy_spec(p)),))
            db.execute("DELETE FROM pending")
            return {"applied": True}
        if op == "revoke":
            fields(p, "grant")
            require(
                db.execute("UPDATE grants SET active=0 WHERE token=?", (p["grant"],)).rowcount, "UNAVAILABLE"
            )
            db.execute("DELETE FROM pending WHERE profile=?", (p["grant"],))
            return {"revoked": True, "previousExposureRecalled": False}
        require(op == "grant")
        fields(
            p,
            "principal host session worktree roles expires",
            "child task classes bodies standing projectRead destination run environment snapshot "
            "toolVersion hubAgent teamRun purpose profileId files",
        )
        for key in [
            "principal",
            "host",
            "session",
            "child",
            "task",
            "run",
            "environment",
            "snapshot",
            "toolVersion",
            "hubAgent",
            "teamRun",
            "profileId",
        ]:
            if key in p:
                ident(p[key])
        roles = set(bounded(p["roles"], min_count=1))
        require(roles <= ROLES and p["host"] in {"claude", "codex", "fixture", "hub", "service"})
        for path in bounded(p.get("files", [])):
            resource(path)
        require(p.get("destination", "local") in {"local", "model"})
        if p.get("destination") == "model":
            require(roles <= {"reader", "agent", "participant", "publisher"}, "UNAUTHENTICATED")
        require(isinstance(p.get("projectRead", False), bool))
        require(p.get("purpose", "history") in {"history", "investigation", "coordination"})
        classes = set(bounded(p.get("classes", [])))
        bodies = set(bounded(p.get("bodies", [])))
        standing = set(bounded(p.get("standing", [])))
        require(bodies <= classes <= KINDS and standing <= classes and "binary" not in standing)
        info = checkout(p["worktree"])
        require(canonical(info["anchor"]) == meta["anchor"], "FENCED")
        require(not state.is_relative_to(info["tree"][0]), "FENCED")
        expires = integer(p["expires"], millis() + 1)
        # Authenticated source, not an agent-provided event field.
        principal = p["principal"]
        require(principal != "workspace")
        source = keyed(meta["secret"], principal, p["host"], p["session"], p.get("child"), info["tree"])
        grant = {
            **p,
            "worktree": info["tree"],
            "source": source,
            "roles": sorted(roles),
            "classes": sorted(classes),
            "bodies": sorted(bodies),
            "standing": sorted(standing),
            "destination": p.get("destination", "local"),
            "purpose": p.get("purpose", "history"),
        }
        token = secrets.token_hex(32)
        db.execute(
            "INSERT INTO grants VALUES(?,?,?,?,1)", (digest(token), principal, canonical(grant), expires)
        )
        # Renewing an ingress grant retires the previous local writer for that
        # source and role. Independent witnesses keep separate leases.
        for role in roles & {"observer", "executor", "agent", "custodian", "importer"}:
            db.execute(
                """INSERT INTO writers VALUES(?,?,?,1) ON CONFLICT(source,role) DO UPDATE
                          SET token=excluded.token,generation=generation+1""",
                (source, role, digest(token)),
            )
        return {
            "schema": SCHEMA,
            "socket": str(state / "broker.sock"),
            "token": token,
            "grant": digest(token),
            "project": meta["project"],
            "tree": info["tree"][0],
        }


class Authority:
    """Actor-scoped local transaction. A response stays inside this boundary until validated."""

    def __init__(self, directory, token, cwd, clock=millis):
        self.state = Path(directory).resolve(strict=True)
        private(self.state)
        self.db = connect(self.state / "control.db")
        self.token = digest(token)
        self.clock = clock
        self.cwd = cwd
        self.attached = {}
        self.touched = set()
        self.expires = 2**53 - 1
        try:
            self.load()
        except BaseException:
            self.db.close()
            raise

    def load(self):
        row = self.db.execute("SELECT * FROM grants WHERE token=? AND active=1", (self.token,)).fetchone()
        require(row and row["expires"] > self.clock(), "UNAUTHENTICATED")
        self.grant = json.loads(row["binding"])
        self.actor = self.grant["principal"]
        self.roles = set(self.grant["roles"])
        self.expires = row["expires"]
        self.meta = self.db.execute("SELECT * FROM metadata").fetchone()
        self.policy = json.loads(self.meta["policy"])
        self.project = self.meta["project"]
        self.enabled = set(self.policy["enabled"])
        if self.grant["destination"] == "model":
            self.feature("model")
        self.check_project()

    def check_project(self):
        info = checkout(self.cwd)
        require(
            info["tree"] == self.grant["worktree"] and canonical(info["anchor"]) == self.meta["anchor"],
            "FENCED",
        )

    def feature(self, feature):
        require(feature in self.enabled, "UNSUPPORTED")

    def role(self, *allowed):
        require(self.roles.intersection(allowed), "UNAUTHENTICATED")

    def writer(self, role):
        require(
            self.db.execute(
                "SELECT 1 FROM writers WHERE source=? AND role=? AND token=?",
                (self.grant["source"], role, self.token),
            ).fetchone(),
            "FENCED",
        )

    def gap_writer(self):
        self.feature("capture")
        self.feature("pending")
        self.role("executor", "observer")
        require("gap" in self.grant["classes"], "UNSUPPORTED")
        self.writer("observer" if "observer" in self.roles else "executor")

    def key(self, *parts):
        return keyed(self.meta["secret"], *parts)

    def attach(self, schema, layout):
        require(schema in {"local", "team", "registry"})
        if schema in self.attached:
            return
        name = self.key("vault", schema, self.actor if schema == "local" else self.project)
        path = self.state / (name + ".db")
        row = self.db.execute("SELECT * FROM files WHERE name=?", (name,)).fetchone()
        if row is None:
            # No resurrection by automatic reinitialization if only one file survived.
            require(not path.exists(), "FENCED")
            path.touch(mode=0o600, exist_ok=False)
            with contextlib.closing(connect(path)) as store:
                store.executescript(layout)
                store.execute("CREATE TABLE watermark(incarnation TEXT,revision INTEGER)")
                incarnation = opaque()
                store.execute("INSERT INTO watermark VALUES(?,0)", (incarnation,))
            self.db.execute("INSERT INTO files VALUES(?,?,0,1)", (name, incarnation))
        require(path.is_file(), "FENCED")
        private(path)
        self.db.execute("ATTACH DATABASE ? AS " + schema, (path.as_uri() + "?mode=rw",))
        configure(self.db, schema)
        self.attached[schema] = name

    def begin(self):
        self.db.execute("BEGIN IMMEDIATE")
        self.revalidate()
        for schema, name in self.attached.items():
            record = self.db.execute("SELECT incarnation,revision FROM files WHERE name=?", (name,)).fetchone()
            current = self.db.execute(f"SELECT incarnation,revision FROM {schema}.watermark").fetchone()
            require(current == record, "FENCED")
            if schema != "registry":
                require(
                    self.db.execute(f"SELECT v FROM {schema}.docs_config WHERE k='secure-delete'").fetchone()[0]
                    == 1,
                    "FENCED",
                )

    def revalidate(self):
        require(self.clock() < self.expires, "STALE_VIEW")
        require(
            self.db.execute("SELECT 1 FROM grants WHERE active=1 AND token=?", (self.token,)).fetchone(),
            "UNAUTHENTICATED",
        )
        require(self.db.execute("SELECT epoch FROM metadata").fetchone()[0] == self.meta["epoch"], "STALE_VIEW")
        self.check_project()

    def commit(self):
        self.revalidate()
        for schema in self.touched:
            self.db.execute(f"UPDATE {schema}.watermark SET revision=revision+1")
            self.db.execute("UPDATE files SET revision=revision+1 WHERE name=?", (self.attached[schema],))
        self.db.commit()

    def close(self):
        self.db.close()  # rolls back the entire operation on any failure
