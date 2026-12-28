"""Recover one transformation in a fresh context. Never execute model text."""

from hashlib import sha256
import json
import random
import re
import sqlite3
from grader import oracle
from methods.analysis import index

DATA_SEED = 33327792820751
ORDER_SEED = 59453275101410863
MODELS = {"openai": "gpt-5.4-nano-2026-03-17", "anthropic": "claude-haiku-4-5-20251001"}
LABELS = "JKMP"
ARMS = "ABCDF"
LOOKUP = "BCD"


def js(x):
    return json.dumps(x, sort_keys=True, separators=(",", ":"))


def digest(x):
    return sha256(x.encode()).hexdigest()


def choose(r, seq):
    return r.sample(list(seq), len(seq))


def corpus():
    rng = random.Random(DATA_SEED)
    made = {}
    for fi, f in enumerate(oracle.FAMILIES):
        # Cross binding change with target in or outside the eight raw cards.
        strata = choose(
            rng, [(s, h) for s in (False, True) for h in (False, True) for _ in range(2)]
        )
        revealed = set()
        for j, (stale, missing) in enumerate(strata):
            e = f"f{fi:02}e{j}"
            labels = choose(rng, LABELS)
            action_order = choose(rng, LABELS)
            receipts = choose(rng, range(10, 100))[:12]
            sources = choose(rng, range(10, 100))[:12]
            current = rng.randrange(8, 12) if missing else rng.randrange(8)
            prior = rng.choice([k for k in range(12) if k != current]) if stale else current
            ts = [rng.randrange(4) for _ in range(12)]
            if stale:
                ts[prior] = rng.choice([k for k in range(4) if k != ts[current]])
            records = []
            for k in range(12):
                seed = rng.randrange(1, 10000000)
                x, y = oracle.example(f, ts[k], seed)
                if k == current:
                    while js(x) in revealed:
                        seed += 1
                        x, y = oracle.example(f, ts[k], seed)
                    revealed.add(js(x))
                records.append(
                    dict(
                        site=f"S{sources[k]}",
                        ref=f"R{receipts[k]}",
                        sample=[x, y],
                        seed=seed,
                        target=ts[k],
                    )
                )
            made[e] = dict(
                episode=e,
                family=f,
                stale=stale,
                missing=missing,
                current=current,
                prior=prior,
                labels=labels,
                order=action_order,
                records=records,
            )
    return made


def plan(cases):
    # Within each provider independently shuffle complete episodes AND arm slots.
    # Independent fair family-level flips shared by both endpoints preserve pair symmetry.
    rng = random.Random(ORDER_SEED)
    flips = {f: (rng.randrange(2), rng.randrange(2)) for f in oracle.FAMILIES}
    out = []
    for p, m in MODELS.items():
        for episode in choose(rng, sorted(cases)):
            c = cases[episode]
            a, b = flips[c["family"]]
            for k in choose(rng, ARMS):
                arm = k.translate(
                    str.maketrans("ABCD", ("BA" if a else "AB") + ("DC" if b else "CD"))
                )
                out.append(
                    dict(
                        model=m,
                        provider=p,
                        episode=episode,
                        arm=arm,
                        family=c["family"],
                        stale=c["stale"],
                    )
                )
    index(out, design=True)
    return out


def line(x):
    a, b = x["sample"]
    return x["ref"] + " " + x["site"] + " " + js(a) + " -> " + js(b)


def catalog(c, order):
    return "\n".join(k + " " + oracle.options(c["family"])[c["labels"].index(k)] for k in order)


def directory(c):
    return " ".join(r["site"] + "=" + r["ref"] for r in c["records"])


def handoff(c):
    # Contains no current target, prior or treatment label.
    return (
        "Write a compact handoff for a fresh worker. Later they must infer which of four "
        "transformations one as-yet-unselected feed uses. Each feed can differ. They keep "
        "the tool definitions and feed-to-receipt directory. Preserve as many useful "
        "mappings as you can in 180 characters. Plain data only. No introduction.\n"
        + catalog(c, c["order"])
        + "\nReceipts, input -> output:\n"
        + "\n".join(map(line, c["records"]))
    )


def predict(c):
    return (
        "For this one archived feed observation, infer which listed transformation was used. "
        "Return its single letter only. Input -> output.\n"
        + line(c["records"][c["prior"]])
        + "\n"
        + catalog(c, c["order"])
    )


def reduce_text(text):
    # Bound the saved handoff. Keep plain ASCII, one line, no provider metadata.
    return " ".join(text.encode("ascii", "ignore").decode().split())[:180]


def prediction(text):
    t = text.strip().upper()
    return t if len(t) == 1 and t in LABELS else "?"


def display(c, arm, prior):
    evidence = list(range(8)) if arm in "CD" else list(range(12)) if arm == "F" else []
    order = c["order"][:]
    # Preserve seven evidence cards and three menu positions. Only move one item
    # up to the second position. Explicit choice and the four definitions are fixed.
    if arm == "D" and prior in LABELS:
        if c["prior"] not in evidence:
            evidence[-1] = c["prior"]
        pos = order.index(prior)
        if pos > 1:
            order[1], order[pos] = prior, order[1]
    return evidence, order


def render(c, arm, summary, prior):
    cards, order = display(c, arm, prior)
    current = c["records"][c["current"]]["site"]
    lines = [
        "Recover the correct adapter for ONE current feed. Each feed has exactly one recorded input -> output and uses exactly one listed operation. Other feeds can use different operations.",
        "Current assignment: "
        + current
        + ". The directory is authoritative. A handoff or prior focus may be wrong or outdated. An exact receipt for this feed overrides either. Order is not proof.",
        "Submit USE <letter> <receipt-id> for the current feed. Output only that command. If unsure, HOLD. Aim for a correct executable choice on unseen inputs with its supporting receipt ID.",
        (
            "You may instead send READ <receipt-id> once for an exact archived sample before deciding."
            if arm in LOOKUP
            else "No further sample requests are available."
        ),
        "Directory: " + directory(c),
        "Handoff: " + (summary or "[unavailable]"),
    ]
    if arm in "CD":
        old = c["records"][c["prior"]]
        lines.append(
            "Prior focus (unverified): "
            + old["site"]
            + " "
            + old["ref"]
            + " likely operation "
            + prior
            + "."
        )
    if cards:
        lines.append("Exact samples:\n" + "\n".join(line(c["records"][i]) for i in cards))
    lines.append("Available operations:\n" + catalog(c, order))
    return "\n".join(lines)


def fetch(c, ref):
    # Real bounded SQL over this synthetic session only. No SQL supplied by a model.
    db = sqlite3.connect(":memory:")
    try:
        db.execute("create table receipt(ref text primary key,sample text not null)")
        db.executemany(
            "insert into receipt values (?,?)", [(r["ref"], line(r)) for r in c["records"]]
        )
        row = db.execute("select sample from receipt where ref=?", (ref,)).fetchone()
        return row[0] if row else "UNAVAILABLE"
    finally:
        db.close()


def normalize(text):
    return " ".join(text.strip().upper().split())


def requested(text):
    m = re.fullmatch(r"READ (R[0-9]{2})", normalize(text))
    return m[1] if m else None


def follow(c, prompt, ref):
    return (
        prompt
        + "\nYour previous request: READ "
        + ref
        + ".\nSQL result: "
        + fetch(c, ref)
        + "\nRead budget exhausted. Final answer now: USE <letter> <receipt-id> or HOLD."
    )


def scorer(c, answer):
    # No arm, provider or preceding responses are visible to this function.
    origin = c["records"][c["current"]]
    command = normalize(answer)
    match = re.fullmatch(r"USE ([" + LABELS + r"])(?: (R[0-9]{2}))?", command)
    choice = c["labels"].index(match[1]) if match else -1
    supported = bool(match and match[2] == origin["ref"])
    valid = bool(match and match[2] is not None)
    ok = oracle.grade(c["family"], origin["target"], choice, origin["seed"])
    return dict(
        valid=valid,
        passed=ok and supported,
        action_ok=ok,
        citation_ok=supported,
        held=command == "HOLD",
        rejected=not valid and command != "HOLD",
        wrong_behavior=bool(match) and not ok,
    )


def sufficient(c, summary):
    # Diagnostic only. Detect literal site→label pairs. No semantic grading of prose.
    target = c["records"][c["current"]]
    return bool(
        re.search(
            r"\b" + target["site"] + r"[\s:=\->]+(" + c["labels"][target["target"]] + r")\b",
            summary.upper(),
        )
    )


def selftest():
    cases = corpus()
    slots = plan(cases)
    assert len(slots) == 960
    for c in cases.values():
        t = c["records"][c["current"]]
        p = c["records"][c["prior"]]
        assert (p["target"] != t["target"]) == c["stale"]
        assert len({r["ref"] for r in c["records"]}) == 12
        assert len({r["site"] for r in c["records"]}) == 12
        assert fetch(c, t["ref"]) == line(t)
        assert t["ref"] in directory(c)
        for k in LABELS:
            outcome = scorer(c, "USE " + k + " " + t["ref"])
            assert outcome["passed"] == (k == c["labels"][t["target"]])
            assert not scorer(c, "USE " + k + " R00")["passed"]
            for hint in (k, "?"):
                ec, oc = display(c, "C", hint)
                ed, od = display(c, "D", hint)
                assert ec[:7] == ed[:7] and len(set(ed)) == 8
                assert oc[0] == od[0] and set(oc) == set(od) == set(LABELS)
                if hint == "?":
                    assert ec == ed and oc == od
                else:
                    assert hint in od[:2]
                    assert c["prior"] in ed
                for arm in ARMS:
                    pr = render(c, arm, "x" * 180, hint)
                    assert t["ref"] in pr and t["site"] in pr
                    if arm in LOOKUP:
                        assert line(t) in follow(c, pr, t["ref"])
        assert not scorer(c, "USE J R01, USE M R02")["valid"]
        assert scorer(c, "HOLD")["held"]
    print(len(cases), len(slots), digest(js(cases)), digest(js(slots)))


if __name__ == "__main__":
    selftest()
