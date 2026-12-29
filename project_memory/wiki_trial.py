"""Disposable integration fixture for the addressed-message wiki acceptance test.

Run against an already prepared disposable checkout only. No Hub connection,
inference, project enrollment, hook installation, or conversation capture.
"""

import os
import sys
from pathlib import Path

from .authority import admin, initialize, millis
from .broker import Broker
from .validation import SCHEMA, canonical, decode, opaque


def main():
    os.umask(0o077)
    op, directory, *args = sys.argv[1:]
    state = Path(directory).resolve()
    if op == "init":
        root, host, session, module, *child = args
        initialize(state, root, {"enabled": ["coordination"], "intervalMs": 30000, "windowMs": 120000})
        for name, roles in [("producer", ["coordinator", "publisher"]), ("consumer", ["participant"])]:
            p = dict(
                host=host,
                principal=name,
                session=session if name == "consumer" else "trial-producer",
                expires=millis() + 3600000,
                worktree=str(Path(root).resolve()),
                roles=roles,
            )
            if child and name == "consumer":
                p["child"] = child[0]
            result = admin(state, "grant", p)
            (state / (name + ".json")).write_text(canonical(result))
    broker = Broker(state)

    def call(name, method, **params):
        profile = decode((state / (name + ".json")).read_bytes())
        return broker.request(
            profile["token"], profile["tree"], dict(schema=SCHEMA, requestId=opaque(), op=method, params=params)
        )

    if op == "init":
        call("producer", "family", family="units", owner="producer", suite="fixture")
        call(
            "producer",
            "assign",
            work="consumer-task",
            modules=[module],
            generation=0,
            owner="consumer",
            channel="consumer-channel",
            lease=millis() + 3600000,
        )
        call("consumer", "xref", work="consumer-task", family="units", property="scale", relation="intent")
        print(state / "consumer.json")
    elif op == "open":
        trial = call(
            "producer",
            "signal",
            family="units",
            properties=["scale"],
            summary="Review the units contract.",
            opening=args[0] if args else "Do these units still apply?",
        )
        print(trial["stakeholders"][0]["request"])
    elif op == "ack":
        print(canonical(call("consumer", "acknowledge", request=args[0])))
    elif op == "list":
        print(canonical(call("consumer", "inbox")))
    else:
        raise ValueError("Choose init, open, list or ack.")


if __name__ == "__main__":
    main()
