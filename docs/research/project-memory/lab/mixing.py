"""A small, labeled semantic retrieval stress test. No client logs or live corpus.
Default run grades frozen similarities. --live-embeddings calls the API twice.
"""

import json
import math
from hashlib import sha256
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
# Adjacent cases disambiguate the same literal with opposite interpretations.
# Columns are new observation, belief, correct historical record, correct tool.
CASES = [
    (
        "Check the branch after integration.",
        "The source code merge switched lines of development.",
        "Topic branch history showing the second parent of the merge.",
        "List the Git branches containing a revision.",
    ),
    (
        "Check the branch after a load shift.",
        "This is an electrical circuit in the building.",
        "Panel schedule of branch circuit loads and breaker ratings.",
        "Read amperage per distribution circuit.",
    ),
    (
        "Why did the port stop responding after startup?",
        "A local service has a listener issue.",
        "Service startup log reporting a busy TCP port.",
        "List socket listeners by process.",
    ),
    (
        "Why did the port stop responding during docking?",
        "A sea terminal is delaying arrivals.",
        "Harbor operations report on berth assignment delays.",
        "Find ship queues at marine ports.",
    ),
    (
        "Check the scale on this sheet.",
        "The drawing uses architectural units.",
        "Viewport ratio applied to a building plan in paper space.",
        "Read drawing scale from a layout.",
    ),
    (
        "Check the scale before the next batch.",
        "The packaging line weighs parcels.",
        "Calibration record for warehouse scales.",
        "Read measured mass in kilograms.",
    ),
    (
        "Why was the token rejected by the service?",
        "A session credential expired.",
        "Expiry evidence for an access token issued at login.",
        "Read the credential expiry timestamp.",
    ),
    (
        "Why was the token rejected by the parser?",
        "The lexer found invalid syntax.",
        "Compiler trace of a malformed string token.",
        "Show the lexical token stream.",
    ),
    (
        "Check the migration after deploy.",
        "The database schema changed.",
        "Column type conversion in the previous database migration.",
        "List applied schema changes.",
    ),
    (
        "Check the migration after winter.",
        "Birds are changing seasonal routes.",
        "Bird tracking observations for the spring migration.",
        "Map seasonal animal movements.",
    ),
    (
        "Recover the index after the write.",
        "The text search catalog was corrupted.",
        "Full-text index integrity report after a document insert.",
        "List search segments and posting counts.",
    ),
    (
        "Recover the index after the rebalance.",
        "The market benchmark changed constituents.",
        "Last published weights for the equity index.",
        "Read financial benchmark composition.",
    ),
    (
        "The seal failed verification.",
        "The approval document lost certification.",
        "Registry of the engineer stamp on a submitted plan.",
        "Check document signoff status.",
    ),
    (
        "The seal failed under pressure.",
        "The pump has a mechanical leak.",
        "Maintenance notes for a damaged pump gasket.",
        "Inspect the pressure decay measurement.",
    ),
    (
        "Inspect the grid before positioning.",
        "The map uses surveyed coordinates.",
        "Local survey grid origin and datum transformation.",
        "Resolve projected map coordinates.",
    ),
    (
        "Inspect the grid before rendering.",
        "The web layout is responsive.",
        "Responsive columns changing at a CSS breakpoint.",
        "Show computed layout track sizes.",
    ),
    (
        "Why is the queue backing up in the worker?",
        "An asynchronous job handler is slow.",
        "Task backlog for the message broker.",
        "Read consumer lag by queue.",
    ),
    (
        "Why is the queue backing up at the light?",
        "Intersection signal timing changed.",
        "Vehicle counts in the turn lane at rush hour.",
        "Measure the traffic queue at a junction.",
    ),
    (
        "Find the path after renaming.",
        "We moved a source file.",
        "Repository log of a directory rename.",
        "List file paths tracked in Git.",
    ),
    (
        "Find the path after regrading.",
        "We changed surface drainage.",
        "Flow line over the altered terrain.",
        "Trace downhill water movement on a surface.",
    ),
]


def inputs():
    queries = []
    for i, (q, h, _, _) in enumerate(CASES):
        queries.extend([q, h, q + " " + h, q + " " + CASES[i ^ 1][1]])
    docs = [t for row in CASES for t in row[2:]]
    return queries, docs


def version():
    return sha256(json.dumps(CASES, separators=(",", ":")).encode()).hexdigest()


def dot(x, y):
    return math.fsum(a * b for a, b in zip(x, y))


def unit(x):
    d = math.sqrt(dot(x, x))
    if not d or not math.isfinite(d):
        raise ValueError("norm")
    return [a / d for a in x]


def score(data):
    assert data["fixture"] == version()
    rows = data["cosines"]
    assert len(rows) == 4 * len(CASES) and all(len(r) == 2 * len(CASES) for r in rows)
    results = {}
    for bad in (False, True):
        for method in ("raw", "mix.25", "mix.50", "mix1", "rewrite", "reserve.50"):
            hits = dict(doc_first=0, tool_first=0, both_first=0, both_top2=0)
            examples = []
            for i in range(len(CASES)):
                q = rows[4 * i]
                h = rows[4 * (i ^ int(bad)) + 1]
                if method == "raw":
                    m = q
                elif method == "rewrite":
                    m = rows[4 * i + 2 + int(bad)]
                else:
                    alpha = 0.25 if method == "mix.25" else (1 if method == "mix1" else 0.5)
                    # The final L2 multiplier is constant across all candidates.
                    m = [a + alpha * b for a, b in zip(q, h)]
                ranks = []
                for k in [0, 1]:
                    ids = range(k, len(q), 2)
                    order = sorted(ids, key=lambda j: (-m[j], j))
                    if method == "reserve.50":
                        first = min(ids, key=lambda j: (-q[j], j))
                        order = [first] + [j for j in order if j != first]
                    ranks.append(order.index(2 * i + k) + 1)
                hits["doc_first"] += ranks[0] == 1
                hits["tool_first"] += ranks[1] == 1
                hits["both_first"] += max(ranks) == 1
                hits["both_top2"] += max(ranks) <= 2
                examples.append(ranks)
            results[("stale" if bad else "correct") + "/" + method] = dict(
                hits, per_case_ranks=examples
            )
    assert results["correct/raw"] == results["stale/raw"]
    return results


def synthetic():
    assert len(CASES) == 20
    queries, docs = inputs()
    assert len(queries) == 80 and len(docs) == 40
    scores = []
    for i in range(20):
        right = [int(j // 2 == i) for j in range(40)]
        wrong = [int(j // 2 == (i ^ 1)) for j in range(40)]
        scores.extend([[0.1 * x for x in right], right, right, wrong])
    result = score(dict(fixture=version(), cosines=scores))
    assert result["stale/mix.50"]["both_first"] == 0
    assert result["stale/reserve.50"]["both_first"] == 20
    assert result["correct/mix.50"]["both_first"] == 20
    assert unit([3, 4]) == [0.6, 0.8]
    print("Checked frozen fixture and ranking. No network.", version())


def run_live():
    from provider import post

    metadata = dict(fixture=version(), model="voyage-4-lite", dimensions=256, usage={})
    arrays = []
    for kind, texts in zip(("query", "document"), inputs()):
        # A fixed public toy corpus, no caller-provided text.
        data = dict(
            input=texts,
            model=metadata["model"],
            input_type=kind,
            truncation=False,
            output_dimension=256,
        )
        try:
            status, rsp = post("voyage", data)
            if status["http"] != 200:
                return print(json.dumps(status))
            metadata["usage"][kind] = int(rsp["usage"]["total_tokens"])
            rows = sorted(rsp["data"], key=lambda t: t["index"])
            assert [r["index"] for r in rows] == list(range(len(texts)))
            assert all(len(r["embedding"]) == 256 for r in rows)
            arrays.append([unit(row["embedding"]) for row in rows])
        except Exception as e:
            return print(json.dumps(dict(error_class=type(e).__name__)))
    q, d = arrays
    metadata["cosines"] = [[round(dot(x, y), 7) for y in d] for x in q]
    summary = score(metadata)
    # Save numeric similarities only. Never store the raw vectors or responses.
    print(json.dumps(metadata, separators=(",", ":")))
    print(
        json.dumps(
            dict(
                usage=metadata["usage"],
                scores={m: [v[k] for k in ("both_first", "both_top2")] for m, v in summary.items()},
            )
        ),
        file=sys.stderr,
    )


if __name__ == "__main__":
    if sys.argv[1:] == ["--live-embeddings"]:
        run_live()
    elif sys.argv[1:] == ["--check"]:
        synthetic()
    else:
        print(json.dumps(score(json.loads((HERE / "similarity.json").read_text())), indent=2))
