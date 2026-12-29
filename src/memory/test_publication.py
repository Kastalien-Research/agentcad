"""Binary publication must pass each audience's own body admission policy."""

import base64
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import digest, uid
from storage import PAGE
from test_service import Fixture


def binary(data, fidelity):
    return {"encoding": "base64", "value": base64.b64encode(data).decode(), "fidelity": fidelity}


class BinaryPublication(Fixture):
    def producer(self, name, standing, destination="project"):
        rule = {"destination": destination, "kinds": ["result"]}
        self.create(name, owner="alice", **({"standing": rule} if standing else {}))
        return self.actor("alice", ["capture", "owner", "read"], audience=name)

    def check_publication(self, standing):
        owner = self.producer("personal", standing)
        retry = self.open(owner.keyFile)
        for fidelity in ("exact", "partial", "redacted"):
            with self.subTest(fidelity=fidelity):
                data = b"\xff\x00" + (b"x" * (PAGE - 3)) + b"\xf1\x00" + fidelity.encode()
                params = dict(
                    native=uid(), kind="result", turn=uid(), payload=binary(data, fidelity), retry=uid()
                )
                receipt = self.do(owner, "capture", **params)
                self.assertEqual(receipt, self.do(retry, "capture", **params))
                self.fails(
                    "KEY_REUSED", retry, "capture", **{**params, "payload": binary(b"different", fidelity)}
                )
                source = receipt["ref"]
                self.fails("UNAVAILABLE", self.b, "read", ref=source)
                publish = dict(ref=source, destination="project", retry=uid())
                if standing:
                    copy = receipt["published"]
                    self.assertEqual([e["ref"] for e in self.do(self.b, "select")], [copy])
                else:
                    self.assertNotIn("published", receipt)
                    self.assertEqual(self.do(self.b, "select"), [])
                    copy = self.do(owner, "publishEvidence", **publish)["published"]
                self.assertNotEqual(source, copy)
                self.assertEqual(self.do(retry, "publishEvidence", **publish)["published"], copy)
                self.assertEqual(
                    self.do(retry, "publishEvidence", ref=source, destination="project")["published"], copy
                )
                self.assertEqual(len(self.do(self.b, "select")), 1)
                for reader, address in ((owner, source), (self.b, copy)):
                    first = self.do(reader, "read", ref=address)[0]
                    last = self.do(reader, "read", ref=address, lo=PAGE)[0]
                    restored = base64.b64decode(first["data"]) + base64.b64decode(last["data"])
                    self.assertEqual(restored, data)
                    self.assertEqual(first["length"], len(data))
                    self.assertEqual(first["digest"], digest(data))
                    self.assertEqual(
                        first["fidelity"], "binary" if fidelity == "exact" else "partial_binary"
                    )
                    self.assertEqual(
                        first["meta"].get("redacted"), True if fidelity == "redacted" else None
                    )
                    turn = self.do(reader, "turns", session=first["session_ref"])[0]
                    self.assertEqual(turn["status"], "observed" if fidelity == "exact" else "partial")
                self.do(owner, "withdraw", ref=source)
                self.fails("UNAVAILABLE", self.b, "read", ref=copy)
                self.fails("UNAVAILABLE", owner, "read", ref=source)
                self.fails("UNAVAILABLE", retry, "capture", **params)
                self.fails("UNAVAILABLE", retry, "publishEvidence", **publish)
                self.fails("UNAVAILABLE", retry, "publishEvidence", ref=source, destination="project")

    def test_standing_publication(self):
        self.check_publication(True)

    def test_manual_publication(self):
        self.check_publication(False)

    def test_manual_publication_rechecks_owner_session_and_policy(self):
        owner = self.producer("personal", False)
        second_session = self.actor("alice", ["owner"], audience="personal")
        observer = self.actor("alice", ["capture"], audience="personal")
        receipt = self.do(
            owner, "capture", kind="result", native=uid(), payload=binary(b"view", "redacted")
        )
        params = {"ref": receipt["ref"], "destination": "project"}
        self.fails("UNSUPPORTED", observer, "publishEvidence", **params)
        self.fails("UNAVAILABLE", second_session, "publishEvidence", **params)
        self.do(self.admin, "configure", features=["read", "capture", "team", "bodies"])
        self.fails("UNSUPPORTED", owner, "publishEvidence", **params)
        self.assertEqual(self.do(self.b, "select"), [])

    def test_redaction_never_grants_binary_access_or_bypasses_screening(self):
        self.create("limited", classes={"kinds": ["result"], "text": ["result"]})
        reader = self.actor("bob", ["read"], audience="limited")
        owner = self.producer("personal", True, "limited")
        for unsafe in (binary(b"token=do-not-copy", "redacted"), binary(b"data", "partial_binary")):
            self.fails("INVALID", owner, "capture", kind="result", native=uid(), payload=unsafe)
        for fidelity in ("exact", "partial", "redacted"):
            receipt = self.do(
                owner, "capture", kind="result", native=uid(), payload=binary(b"visible", fidelity)
            )
            self.fails("UNAVAILABLE", reader, "read", ref=receipt["published"])
            self.fails("UNAVAILABLE", owner, "publishEvidence", ref=receipt["ref"], destination="project")
        self.assertEqual(self.do(self.b, "select"), [])
        self.assertEqual(self.do(reader, "search", terms=["visible"]), [])
        events = self.do(reader, "select")
        self.assertEqual(len(events), 3)
        self.assertTrue(all(e["fidelity"] == "metadata" and e["length"] is None for e in events))


if __name__ == "__main__":
    unittest.main()
