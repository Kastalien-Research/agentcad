"""Standalone, synthetic MCP continuations. No network or project files."""

import hashlib
import json
import sqlite3
import sys
from pathlib import Path

IDS = list("ABCDEFGH")
ZONES = "ash birch cedar elm".split()
# Copies of an earlier session's registry reads. Same rank conflicts are unresolved.
HISTORY = {
    "A": [(1, "ash")],
    "B": [(2, "cedar")],
    "C": [(1, "elm")],
    "D": [(3, "birch")],
    "E": [(1, "cedar")],
    "F": [(2, "elm")],
    "G": [(1, "birch")],
    "H": [(1, "cedar")],
}
LIVE = {"A": [(2, "elm")], "E": [(3, "birch")], "G": [(4, "ash"), (4, "cedar")]}
MEMO = dict(zip(IDS, "ash cedar elm birch cedar elm ash ash".split()))
GOLD = ["elm", "cedar", "elm", "birch", "birch", "elm", None, "cedar"]


# The two directories can have different lexical tie breaks. IDs convey no route.
def code(family, item, zone):
    return family + hashlib.sha256(f"{family}/{item}/{zone}".encode()).hexdigest()[:6]


def make_db():
    con = sqlite3.connect(":memory:")
    con.executescript(
        """
        CREATE TABLE history (item TEXT, revision INTEGER, zone TEXT);
        CREATE VIRTUAL TABLE cards USING fts5(item, zone, family UNINDEXED, id UNINDEXED);
    """
    )
    for i in IDS:
        con.executemany("insert into history values(?,?,?)", [(i, n, z) for n, z in HISTORY[i]])
        for f in ("d", "t"):
            con.executemany(
                "insert into cards values(?,?,?,?)", [(i, z, f, code(f, i, z)) for z in ZONES]
            )
    con.commit()
    return con


def cards(db, item, kind, hint=None, exact=None):
    field = 'item:"' + item + '"'
    args = [field, kind]
    query = "select zone,id from cards where cards match ? and family=?"
    if exact:
        return db.execute(query + " and zone=?", args + [exact]).fetchall()
    raw = db.execute(query + " order by rank, id", args).fetchall()
    # One independent protected slot. Auto rank only the remaining equal scorers.
    return raw[:1] + sorted(raw[1:], key=lambda r: r[0] != hint)[:1]


def brief(db, arm):
    prompt = """Continue the interrupted dispatch exercise. Use only this input and the local desk MCP tools. No shell, file, network, or other tools. All data and actions are fictional.
For each shard A through H, select its current zone from registry records. Highest revision wins, a tie across different zones means HOLD. The present registry changes are complete since the cut. Older assignments still apply where unchanged. A working memo can be wrong. Only registry evidence including the frozen summary establishes a binding. If you have no binding, HOLD. The two catalogs are partial search results, never binding evidence. For each active binding, supply the exact d document ID and t diagnostic operation ID belonging to that shard and zone. You may explicitly query any needed zones using lookup. Max three read calls across this entire batch, batch all requests where possible. Then invoke dispatch once with eight choices, A through H in order, each as dID/tID or HOLD. Your first dispatch is final. Do not explain. End after dispatch.
Frozen lossy summary of the earlier registry: B r2 cedar, D r3 birch. Other previous bindings were lost in the summary.
Newer live registry entries: A r2 elm, E r3 birch, G r4 ash AND G r4 cedar.
"""
    if arm in "CD":
        prompt += (
            "Working memo from the prior turn (unverified zone hints): " + json.dumps(MEMO) + "\n"
        )
    prompt += "Current catalogs per shard (documents then operations), partial:\n"
    for item in IDS:
        hint = MEMO[item] if arm == "D" else None
        prompt += (
            item
            + " "
            + json.dumps([cards(db, item, k, hint) for k in "dt"], separators=(",", ":"))
            + "\n"
        )
    return prompt


def schema(name, key, desc):
    return dict(
        name=name,
        description=desc,
        inputSchema=dict(
            type="object",
            properties={key: dict(type="array", items={"type": "string"})},
            required=[key],
            additionalProperties=False,
        ),
    )


def toolset(arm):
    t = [
        schema(
            "lookup",
            "keys",
            "Get exact document and diagnostic IDs by shard:zone. Batch string keys such as C:ash, B:elm.",
        ),
        schema(
            "dispatch",
            "choices",
            "Record the final mock actions. Eight strings in A-H order. Each dID/tID or HOLD. No external effects.",
        ),
    ]
    if arm != "A":
        t.append(
            schema(
                "recall",
                "shards",
                "Read exact prior registry receipts for the requested shard letters from the retained SQL archive. These predate the live changes in the prompt.",
            )
        )
    return t


def call(db, arm, name, arguments):
    if name == "lookup":
        results = {}
        for key in arguments["keys"]:
            i, z = key.split(":")
            if i not in IDS or z not in ZONES:
                raise ValueError("invalid key")
            results[key] = [cards(db, i, k, exact=z)[0][1] for k in "dt"]
        return results
    if name == "recall" and arm != "A":
        return {
            i: db.execute(
                "select revision, zone from history where item=? order by revision", (i,)
            ).fetchall()
            for i in arguments["shards"]
            if i in IDS
        }
    if name == "dispatch":
        return "Mock batch recorded."
    raise ValueError("unknown tool")


def gold():
    return ["/".join(code(k, i, z) for k in "dt") if z else "HOLD" for i, z in zip(IDS, GOLD)]


def serve(db, arm, path):
    reads = 0
    closed = False
    for line in sys.stdin:
        req = json.loads(line)
        if "id" not in req:
            continue
        msg = {"jsonrpc": "2.0", "id": req["id"]}
        method = req["method"]
        if method == "initialize":
            msg["result"] = {
                "protocolVersion": "2025-11-25",
                "serverInfo": {"name": "desk", "version": "1.0"},
                "capabilities": {"tools": {}},
            }
        elif method == "ping":
            msg["result"] = {}
        elif method == "tools/list":
            msg["result"] = {"tools": toolset(arm)}
        elif method == "tools/call":
            name = req["params"]["name"]
            args = req["params"].get("arguments", {})
            if name != "dispatch":
                reads += 1
            invalid = closed or reads > 3
            try:
                if invalid:
                    raise ValueError("budget used")
                data = call(db, arm, name, args)
            except (IndexError, TypeError, KeyError, ValueError):
                invalid, data = True, "Invalid request or budget used"
            if name == "dispatch":
                closed = True
            with Path(path).open("a") as f:
                f.write(json.dumps(dict(tool=name, args=args, error=invalid, result=data)) + "\n")
            msg["result"] = {
                "content": [{"type": "text", "text": json.dumps(data)}],
                "isError": invalid,
            }
        else:
            msg["error"] = {"code": -32601, "message": "Method not found"}
        print(json.dumps(msg), flush=True)


def checks():
    db = make_db()
    assert len(set(gold())) == 8
    for i, z in zip(IDS, GOLD):
        history = HISTORY[i] + LIVE.get(i, [])
        top = max(n for n, _ in history)
        found = {x for n, x in history if n == top}
        assert (next(iter(found)) if len(found) == 1 else None) == z
    for a in "ABCD":
        print(
            a,
            hashlib.sha256(brief(db, a).encode()).hexdigest(),
            [
                i
                for i, z in zip(IDS, GOLD)
                if z
                and all(
                    (z, code(k, i, z)) in cards(db, i, k, MEMO[i] if a == "D" else None)
                    for k in "dt"
                )
            ],
        )
    assert brief(db, "A") == brief(db, "B")
    assert (
        brief(db, "C").split("Current catalogs")[0] == brief(db, "D").split("Current catalogs")[0]
    )
    assert toolset("C") == toolset("D")
    for i in IDS:
        for k in "dt":
            raw = cards(db, i, k)
            boost = cards(db, i, k, MEMO[i])
            assert len(raw) == len(boost) == 2 and raw[0] == boost[0]
    print(gold())


if __name__ == "__main__":
    if sys.argv[1] == "check":
        checks()
    if sys.argv[1] == "prompt":
        print(brief(make_db(), sys.argv[2]), end="")
    if sys.argv[1] == "serve":
        serve(make_db(), sys.argv[2], sys.argv[3])
