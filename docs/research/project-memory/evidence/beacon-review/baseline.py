"""Disposable SQLite + synthetic fixtures. No application or model execution."""
import json
import sqlite3
from itertools import permutations


def rankings(private, isolated=False):
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE VIRTUAL TABLE terms USING fts5(tenant UNINDEXED, label UNINDEXED, text)")
    rows = [("A", "first", "alder"), ("A", "second", "birch")]
    if not isolated:
        rows += [("B", "other", private)] * 6
    conn.executemany("INSERT INTO terms VALUES (?,?,?)", rows)
    answer = conn.execute("""SELECT label, bm25(terms) AS rank FROM terms
                             WHERE tenant='A' AND terms MATCH 'alder OR birch'
                             ORDER BY rank, label""").fetchall()
    conn.close()
    return answer


def journal():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE events(sequence INTEGER PRIMARY KEY, revision INTEGER, action TEXT)")
    conn.executemany("INSERT INTO events VALUES (?,?,?)",
                     [(1, 1, "joined"), (2, 2, "change"), (3, 2, "impact_a"), (4, 2, "impact_b"), (5, 3, "ack")])
    def page(key):
        seen = []
        cursor = 0
        while True:
            hit = conn.execute(f"SELECT {key},action FROM events WHERE {key} > ? ORDER BY sequence LIMIT 1",(cursor,)).fetchone()
            if hit is None:
                return seen
            cursor, item = hit
            seen.append(item)
    result = {key: page(key) for key in ["sequence", "revision"]}
    assert set(result["sequence"]) - set(result["revision"]) == {"impact_a", "impact_b"}
    conn.close()
    return result


def sync():
    audits = []
    for trace in permutations((1, 2, 3)):
        high = safe = 0
        high_seen = set()
        committed = set()
        cursors = []
        for source in trace:
            if source > high:
                high_seen.add(source)
                high = source
            committed.add(source)
            while safe + 1 in committed:
                safe += 1
            cursors.append(safe)
        assert safe == 3
        audits.append((trace, len(high_seen), cursors))
    assert audits[1] == ((1, 3, 2), 2, [1, 1, 3])
    return {"maximum_loses_rows":sum(count<3 for _,count,_ in audits), "traces":len(audits),
            "prefix_watermark_132":audits[1][2]}


def ranking_probe():
    # All arms have the same inputs. Two stale explanations outrank the new observation only with feedback.
    def top(items, strength, reserve=False):
        base = sorted(items, key=lambda x: (-x[1], x[0]))
        ranked = sorted(items, key=lambda x: (-(x[1]+strength*x[2]), x[0]))
        result = ([base[0]] if reserve else [])
        result.extend(item for item in ranked if item not in result)
        return [item[0] for item in result[:2]]
    docs = [("old", 8, 1), ("echo", 7, 1), ("reversal", 9, 0)]
    tools = [("recheck", 9, 0), ("inspect_prior", 8, 1), ("inspect_prior_copy", 7, 1)]
    arms = {mode: [top(rows, strength, reserved) for rows in [docs, tools]]
            for mode,strength,reserved in [("C",0,False),("D_zero",0,False),("D",3,False),("D_raw_slot",3,True)]}
    assert arms["D_zero"] == arms["C"]
    for lane, value in enumerate(["reversal","recheck"]):
        assert value in arms["C"][lane] and value not in arms["D"][lane] and value in arms["D_raw_slot"][lane]
    return arms


if __name__ == "__main__":
    private_terms = ["alder", "birch"]
    shared, partitioned = [[rankings(term, isolated) for term in private_terms] for isolated in [False, True]]
    assert shared[0][0][0] != shared[1][0][0] and partitioned[0] == partitioned[1]
    print(json.dumps({"sqlite":sqlite3.sqlite_version,"shared":shared,"partitioned":partitioned,"journal":journal(),
                      "sync":sync(),"toy_ranking":ranking_probe()}, sort_keys=True, indent=2))
