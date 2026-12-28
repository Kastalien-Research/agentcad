"""Explicit cooperating-host integration. No automatic transcript import.

The launcher, not an agent tool, owns these credentials. Each child uses its
own grant. This module never shells out to a tool selected by archive text.
"""

import contextlib
import sqlite3
from pathlib import Path

from .__main__ import client
from .authority import Authority, private
from .validation import Fault, decode, ident, opaque, require


def queue_uncertain(profile, request_id):
    """Optional owner-only outbox for missing receipts. Never retain a payload.

    Use the independent control file and FULL synchronous rollback journal.
    A one-way receipt locator lets a later reconcile distinguish a lost reply
    from an unobserved interval without saving even the original request ID.
    """
    path = Path(profile)
    private(path)
    config = decode(path.read_bytes())
    with contextlib.closing(Authority(path.parent, config["token"], config["tree"])) as a:
        a.begin()
        a.gap_writer()
        now = a.clock()
        a.db.execute("DELETE FROM pending WHERE expires<=?", (now,))
        # 4096 fixed rows under 512 logical bytes apiece per owner.
        require(a.db.execute("SELECT count(*) FROM pending").fetchone()[0] < 4096, "LIMIT")
        source = a.key(a.key("vault", "local", a.actor), a.grant["source"])
        locator = a.key(source, ident(request_id))
        a.db.execute(
            "INSERT OR IGNORE INTO pending VALUES(?,?,?,?,?)",
            (locator, source, a.meta["epoch"], min(now + 86_400_000, a.expires), a.token),
        )
        a.commit()


class ObservationSource:
    def __init__(self, observer, executor, on_gap=None):
        self.observer, self.executor = observer, executor
        self.on_gap = on_gap
        self.failed = []

    def emit(self, kind, key, trusted=False, **params):
        try:
            result = client(
                self.executor if trusted else self.observer, "capture", {"kind": kind, **params}, request_id=key
            )
            require("error" not in result, result.get("error"))
            return result
        except (OSError, Fault, ValueError) as error:
            # Explicit degraded coverage. Do not spool arbitrary tool bytes.
            incident = {"kind": kind, "key": key, "state": "unknown"}
            if isinstance(error, OSError) or str(error) in {"UNAVAILABLE", "BUSY"}:
                try:
                    queue_uncertain(self.executor if trusted else self.observer, key)
                    incident["pending"] = True
                except (OSError, Fault, sqlite3.Error, ValueError):
                    pass
            self.failed.append(incident)
            if self.on_gap:
                self.on_gap(incident)
            return incident

    def __enter__(self):
        self.emit("start", opaque())
        return self

    def __exit__(self, error, value, traceback):
        if not error:
            missing = sum("pending" not in item for item in self.failed)
            if any("pending" in item for item in self.failed):
                for profile in {self.observer, self.executor}:
                    try:
                        state = client(profile, "reconcile", {})
                        if state.get("error") not in (None, "UNSUPPORTED") or state.get("morePossible"):
                            return  # leave the stream open for explicit recovery
                    except (OSError, Fault, ValueError):
                        return
            if missing:
                self.emit("gap", opaque(), count=missing)
            self.emit("end", opaque())

    def propose(self, action, turn, grounding, targets, call=None):
        require(grounding is not None, "MISSING_GROUNDING")
        return self.emit(
            "proposal",
            opaque(),
            turn=turn,
            action=action,
            call=call or action,
            targets=targets,
            grounding=grounding,
        )

    def measure(self, action, turn, check, render, *, call=None):
        """Invoke an already selected read-only check. Redaction belongs to the witness.

        check returns (passed, result). render explicitly selects safe evidence.
        No exception text, environment or raw subprocess output is persisted.
        """
        ids = {"turn": turn, "action": action, "call": call or action}
        self.emit("dispatch", opaque(), trusted=True, **ids)
        try:
            ok, output = check()
        except TimeoutError:
            self.emit("timeout", opaque(), **ids)
            raise
        except Exception:
            self.emit("error", opaque(), trusted=True, **ids)
            raise
        text = render(output)
        return self.emit(
            "test_result", opaque(), trusted=True, result="success" if ok else "failure", text=text, **ids
        )
