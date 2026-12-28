"""Secondary check using answer indices and convolution, without either scorer."""

from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
import json
import routing, study

HERE = Path(__file__).resolve().parent


def rows(name):
    lines = (HERE / name).read_text().splitlines()
    keys = json.loads(lines[0])
    return [dict(zip(keys, json.loads(row), strict=True)) for row in lines[1:]]


def check(sums, observed, p):
    # Dynamic program counts ways signs can sum to each integer, including zeros.
    assert len(sums) == 12 and len(set(map(len, sums.values()))) == 1
    counts = {0: 1}
    for group in sums.values():
        number = sum(group)
        nxt = Counter()
        for old, n in counts.items():
            nxt[old + number] += n
            nxt[old - number] += n
        counts = nxt
    total = sum(map(sum, sums.values()))
    assert abs(total / sum(map(len, sums.values())) - observed) < 1e-12
    assert sum(counts.values()) == 4096
    assert sum(n for key, n in counts.items() if abs(key) >= abs(total)) == p * 4096


def commands():
    cases = study.corpus()
    data = rows("observations.jsonl")
    actual = json.loads((HERE / "results.json").read_text())
    answers = {(x["provider"], x["episode"], x["stage"]): x["response"] for x in data}
    assert len(answers) == len(data)
    differences = {k: defaultdict(list) for k in ["BA", "DC"]}
    for e, c in cases.items():
        rec = c["records"][c["current"]]
        exact = "USE " + c["labels"][rec["target"]] + " " + rec["ref"]
        for m in study.MODELS:
            passed = {}
            for a in "ABCDF":
                response = answers[m, e, a]
                if a in "BCD" and response.startswith("READ "):
                    response = answers[m, e, a + "2"]
                passed[a] = int(response == exact)
            for contrast, bins in differences.items():
                bins[c["family"]].append(passed[contrast[0]] - passed[contrast[1]])
    for k, g in differences.items():
        obj = actual["contrasts"]["passed"][k]
        check(g, obj["delta"], obj["whole_family_flip_p"])


def routes():
    assert (
        sha256((HERE / "routing-lock.json").read_bytes()).hexdigest()
        == "ff25f2819688b60c05a48d73a57d0e840c3ddc2df49ea98531157e92f182d2c2"
    )
    data = rows("routing-observations.jsonl")
    result = json.loads((HERE / "routing-results.json").read_text())
    answers = {(x["provider"], x["episode"], x["stage"]): x["choice"] for x in data}
    assert len(answers) == len(data)
    differences = {k: defaultdict(list) for k in ["KR", "GR_unchanged", "GR_rebound"]}
    for e, c in routing.corpus().items():
        site = [k for k, ok in c["now"] if ok][0]
        answer = c["labels"][c["records"][site]["target"]]
        for m in study.MODELS:
            hit = {k: int(answers[m, e, k] == answer) for k in "HRGK"}
            for code in ("KR", "GR_rebound" if c["changed"] else "GR_unchanged"):
                differences[code][c["family"]].append(hit[code[0]] - hit["R"])
    for k, g in differences.items():
        obj = result["primary"][k]
        check(g, obj["delta"], obj["raw_p"])


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions")
    commands()
    routes()
    print("Five paired differences and exact tails matched using answer keys and convolution")
