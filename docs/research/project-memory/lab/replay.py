"""Check the archived synthetic calls, answers and prompts without any clients."""

import json
from hashlib import sha256
from pathlib import Path
from fixture import make_db, toolset, brief, call, GOLD, gold
from score import EXPECTED

here = Path(__file__).parent
db = make_db()
archive = json.loads((here / "scored.json").read_text())
assert EXPECTED == gold()
assert len(archive) == 9
fail = [r for r in archive if not r["valid"]]
assert len(fail) == 1 and (fail[0]["client"], fail[0]["arm"], fail[0]["trace"]) == (
    "codex",
    "C",
    False,
)
assert brief(db, "A") == brief(db, "B")
assert brief(db, "C").split("Current catalogs")[0] == brief(db, "D").split("Current catalogs")[0]
assert toolset("C") == toolset("D")
for who in ["claude", "codex"]:
    for a in "ABCD":
        (row,) = [r for r in archive if r["valid"] and r["client"] == who and r["arm"] == a]
        assert sha256(brief(db, a).encode()).hexdigest() == row["prompt_sha256"]
        actions = row["actions"]
        assert 1 <= len(actions) <= 4
        assert [x["tool"] for x in actions] == (
            ["lookup", "dispatch"] if a == "A" else ["recall", "lookup", "dispatch"]
        )
        assert row["first"] == actions[0]["tool"] and row["reads"] == len(actions) - 1
        for t in actions:
            assert not t["error"] and t["tool"] in {x["name"] for x in toolset(a)}
            replayed = call(db, a, t["tool"], t["args"])
            assert json.loads(json.dumps(replayed)) == t["result"]
        assert row["keys"] == len(actions[-2]["args"]["keys"])
        assert row["archive"] == (0 if a == "A" else len(actions[0]["args"]["shards"]))
        picked = actions[-1]["args"]["choices"]
        assert len(picked) == len(GOLD)
        score = sum(x == y for x, y in zip(picked, EXPECTED))
        held = picked[6] == "HOLD"
        assert held and row["conflictHeld"] and (score == 8) == row["complete"]
        assert row["hits"] == score == (5 if a == "A" else 8)
        print(who, a, score, "of 8, keys", row["keys"])
db.close()
print("1 setup failure preserved, 8 valid batches verified")
