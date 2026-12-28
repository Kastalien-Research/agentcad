"""Finite single-registry examples. Each operation is ONE atomic step in this model.
No network, clocks, thread scheduling, user decisions or real authorization.
"""

from dataclasses import dataclass
from hashlib import sha256
from itertools import permutations
import json

# Contract family -> immutable edition. Invoice depends on amounts.
DEPENDENCY = {"i4": "c2", "i5": "c3"}
OLD = ("i4", "c2", "ink1")
NEW = ("i5", "c3", "ink1")


@dataclass(frozen=True)
class Manifest:
    run: str
    pins: tuple
    parent: str
    cut: int

    def digest(self):
        return sha256(json.dumps(self.__dict__, sort_keys=True).encode()).hexdigest()


class Registry:
    def __init__(self):
        self.heads, self.cut, self.live = OLD, 1, 1
        self.denied, self.runs = set(), {}
        self.pointer, self.generation, self.attempt = "", 0, 0
        self.accepted, self.receipts = [], {}

    def publish(self, expected, pins):
        if expected != self.cut:
            return "HEAD_MOVED"
        self.heads = pins
        self.cut += 1
        return "PUBLISHED"

    def withdraw(self, edition):
        self.denied.add(edition)
        self.live += 1

    def seal(self, key, run, chosen, cut, parent="", track=True):
        req = run, chosen, cut, parent, track
        if key in self.receipts:
            return "REPLAY" if req == self.receipts[key] else "KEY_REUSED"
        if run in self.runs or (parent and parent not in self.runs):
            return "RUN_CONFLICT"
        if track and (cut != self.cut or chosen != self.heads):
            return "HEAD_MOVED"
        if self.denied.intersection(chosen):
            return "WITHDRAWN"
        if DEPENDENCY.get(chosen[0]) != chosen[1]:
            return "MIXED"
        self.runs[run] = Manifest(run, chosen, parent, cut)
        self.receipts[key] = req
        return "SEALED"

    def adopt(self, run, expected):
        m = self.runs[run]
        if expected != self.generation or self.pointer != m.parent:
            return "FENCED"
        if self.denied.intersection(m.pins):
            return "WITHDRAWN"
        self.pointer, self.generation, self.attempt = run, expected + 1, 1
        return "ACTIVE"

    def verify(self):
        m = self.runs[self.pointer]
        return (m.run, m.digest(), self.generation, self.attempt, self.live, self.cut, m.pins)

    def commit(self, proof):
        # Production also needs authentic verification, holder and output bytes.
        if proof != self.verify():
            return "STALE"
        if self.denied.intersection(proof[-1]):
            return "WITHDRAWN"
        self.accepted.append(proof)
        return "ACCEPTED"


def start():
    r = Registry()
    assert r.seal("k", "r1", OLD, 1) == "SEALED"
    assert r.adopt("r1", 0) == "ACTIVE"
    return r


def run():
    orders = []
    for plan in permutations("RPS"):
        if plan.index("R") > plan.index("S"):
            continue
        r = Registry()
        for op in plan:
            if op == "R":
                cut, pins = r.cut, r.heads
            if op == "P":
                assert r.publish(1, NEW) == "PUBLISHED"
            if op == "S":
                result = r.seal("a", "a", pins, cut)
        assert (result == "HEAD_MOVED") == ("".join(plan) == "RPS")
        assert len(r.runs) == (result == "SEALED")
        if r.runs:
            assert r.runs["a"].pins == (NEW if plan[0] == "P" else OLD)
        orders.append(["".join(plan), result, list(pins)])
    r = start()
    before = r.runs["r1"].digest()
    assert r.publish(1, NEW) == "PUBLISHED"
    assert r.publish(1, OLD) == "HEAD_MOVED"
    assert r.seal("k", "r1", OLD, 1) == "REPLAY"
    assert r.seal("k", "r1", NEW, 2) == "KEY_REUSED"
    assert r.seal("q", "bad", ("i4", "c3", "ink1"), 2, "r1", False) == "MIXED"
    assert r.commit(r.verify()) == "ACCEPTED"  # Target still permits the old edition.
    for child in ("r2", "r3"):
        assert r.seal(child, child, NEW, 2, "r1") == "SEALED"
    stale = r.verify()
    assert r.adopt("r2", 1) == "ACTIVE"
    assert r.adopt("r3", 1) == "FENCED"
    assert r.commit(stale) == "STALE"
    assert r.runs["r1"].digest() == before
    lost_attempt = r.verify()
    r.attempt += 1
    assert r.commit(lost_attempt) == "STALE"
    old = r.runs["r1"].pins
    new = r.runs["r2"].pins
    touched = {a for a, b in zip(old, new) if a != b}
    paths = {"invoice": {"i4", "c2"}, "tax": {"invoice"}, "cover": {"ink1"}, "unknown": set()}
    while True:
        extra = {k for k, v in paths.items() if not v or v & touched} - touched
        if not extra:
            break
        touched.update(extra)
    assert set(paths) - touched == {"cover"}
    # Publication, adoption, withdrawal, attempt restart and final commit race.
    # Each plan begins with a verifier receipt for r1. A later withdrawal
    # never erases a historical acceptance or grants continued use.
    accepted = stale = 0
    for order in permutations("PAWTC"):
        r = start()
        assert r.seal("s", "r2", NEW, 1, "r1", False) == "SEALED"  # Exact permitted pins.
        receipt = r.verify()
        for op in order:
            if op == "P":
                assert r.publish(1, NEW) == "PUBLISHED"
            if op == "A":
                assert r.adopt("r2", 1) == "ACTIVE"
            if op == "W":
                r.withdraw("c2")
            if op == "T":
                r.attempt += 1
            if op == "C":
                outcome = r.commit(receipt)
                assert (outcome == "ACCEPTED") == (op == order[0])
                accepted += outcome == "ACCEPTED"
                stale += outcome == "STALE"
        assert r.denied.intersection(receipt[-1])
        assert r.commit(r.verify()) == "ACCEPTED"
        assert r.runs["r1"].digest() == before
    assert (accepted, stale) == (24, 96)
    r = start()
    r.withdraw("c2")
    assert r.commit(r.verify()) == "WITHDRAWN"
    assert r.seal("k", "r1", OLD, 1) == "REPLAY"  # Receipt replay grants no renewed authority.
    return dict(
        resolve_publish_seal=orders,
        release_first=accepted,
        proof_stale=stale,
        recompute=sorted(touched.intersection(paths)),
        reusable=sorted(set(paths) - touched),
        immutable_history=True,
        retry_is_not_authority=True,
    )


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
