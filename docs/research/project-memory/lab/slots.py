"""Deterministic shortlists over synthetic SQLite evidence and tool descriptions."""

import json
import sqlite3


def shortlist(raw, feedback, counter=None, enabled=False):
    # Already-authorized matches sorted by the trusted local ranker.
    primary = list(dict.fromkeys(raw))
    out = primary[:6]
    if counter and counter not in out:
        out.append(counter)
    if enabled and list(dict.fromkeys(feedback)) != primary:
        # A new item gets at most one reserved slot. Ties break by raw rank, then ID.
        allowed = [k for k in dict.fromkeys(feedback) if k not in out]

        def key(k):
            i = primary.index(k) + 1 if k in primary else None
            j = feedback.index(k) + 1
            return (-((1 / (4 + i) if i else 0) + 0.25 / (4 + j)), i or 10**9, k)

        # Prefer a genuinely new candidate outside the raw display window.
        baseline = out + [x for x in primary if x not in out][: 8 - len(out)]
        add = [k for k in allowed if k not in baseline]
        if add:
            out.append(min(add, key=key))
    out.extend(k for k in primary if k not in out)
    return out[:8]


def run():
    db = sqlite3.connect(":memory:")
    db.execute("create virtual table candidates using fts5(label,kind unindexed,id unindexed)")
    checked = 0
    examples = {}
    for kind in ["evidence", "tool"]:
        for n in [0, 1, 6, 7, 8, 11, 20, 100]:
            db.execute("delete from candidates")
            db.executemany(
                "insert into candidates values(?,?,?)",
                [("invoice observation", kind, "r%03d" % i) for i in range(n)]
                + [
                    ("decimal conversion", kind, "useful"),
                    ("legacy cents", kind, "stale"),
                    ("units differ", kind, "challenge"),
                ],
            )

            def ranked(term):
                return [
                    row[0]
                    for row in db.execute(
                        "select id from candidates where candidates match ? and kind=? order by rank,id",
                        (term, kind),
                    )
                ]

            raw = ranked("invoice")
            for counter in [None, "challenge", raw[0] if raw else None]:
                base = shortlist(raw, [], counter)
                for hint in ["decimal", "legacy", "invoice", "unmatched"]:
                    aux = ranked(hint)
                    assert shortlist(raw, aux, counter, False) == base
                    out = shortlist(raw, aux, counter, True)
                    assert len(out) == len(set(out)) <= 8
                    assert len(set(out) - set(base)) <= 1 and len(set(base) - set(out)) <= 1
                    assert out[: min(len(raw), 6)] == raw[:6]
                    if counter:
                        assert counter in out
                    if hint == "decimal":
                        assert "useful" in out
                    if hint == "legacy":
                        assert "stale" in out
                    if hint in ["invoice", "unmatched"]:
                        assert out == base
                    if n == 20 and counter == "challenge" and kind == "evidence":
                        examples[hint] = out
                    checked += 1
    db.close()
    return dict(cases=checked, twenty_distractors=examples)


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
