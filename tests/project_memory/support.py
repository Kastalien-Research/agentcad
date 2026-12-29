import tempfile
import unittest
from pathlib import Path

from project_memory.authority import KINDS, admin, initialize, millis
from project_memory.broker import Broker
from project_memory.validation import Fault, SCHEMA, opaque


class Case(unittest.TestCase):
    features = ["capture", "bodies", "sql", "publish", "team"]

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / "checkout"
        self.root.mkdir()
        self.state = self.base / "broker"
        self.now = millis()
        self.policy = {"enabled": self.features, "intervalMs": 30_000, "windowMs": 120_000}
        self.setup_policy()
        self.project = initialize(self.state, self.root, self.policy)
        self.broker = Broker(self.state, lambda: self.now)

    def setup_policy(self):
        pass

    def grant(self, name, *roles, **opts):
        return admin(
            self.state,
            "grant",
            {
                "host": "codex",
                "session": name,
                "principal": name,
                "roles": list(roles),
                "worktree": str(self.root),
                "expires": self.now + 3600_000,
                **opts,
            },
        )

    def writer(self, actor="alice", **extra):
        return self.grant(
            actor,
            "reader",
            "observer",
            "executor",
            "custodian",
            "agent",
            "binary",
            **{"classes": sorted(KINDS), "bodies": sorted(KINDS), **extra},
        )

    def call(self, auth, op, *, audience="private", nonce=None, **params):
        return self.broker.request(
            auth["token"],
            auth["tree"],
            {
                "schema": SCHEMA,
                "requestId": nonce or opaque(),
                "op": op,
                "params": params,
                "audience": audience,
            },
        )

    def rejects(self, code, *args, **kwargs):
        with self.assertRaisesRegex(Fault, "^" + code + "$"):
            self.call(*args, **kwargs)
