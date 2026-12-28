"""Automatic evidence delivery. Synthetic only, offline checks by default."""

import concurrent.futures as futures
import json, os, random, sys, threading, time
from pathlib import Path
from hashlib import sha256
import sqlite3
import study as s
import trial as t
from provider import compact, post, observe

ROOT = Path(__file__).resolve().parent
ARMS = "HRGK"
LIMIT = 128
COUNT = 480
CAP = 1_250_000  # microdollars
SEEDS = (817026445019271, 38573520075161, 97208013803013, 32655127405514)


def enabled(route):
    return next(site for site, on in route if on)


def revision(r, sites, active):
    shuffled = s.choose(r, [v for v in sites if v != active])
    shuffled.insert(r.randrange(4), active)
    return [
        [site, site == active or (i > shuffled.index(active) and bool(r.randrange(2)))]
        for i, site in enumerate(shuffled)
    ]


def corpus():
    route_rng, labels_rng, sample_rng = map(random.Random, SEEDS[:3])
    cases = {}
    for fi, f in enumerate(s.oracle.FAMILIES):
        focal_inputs = set()
        for i, (change, hit) in enumerate(
            s.choose(route_rng, [(c, h) for c in (True, False) for h in (True, False)])
        ):
            e = f"q{fi:02}e{i}"
            sites = [f"S{n}" for n in route_rng.sample(range(10, 100), 4)]
            current = route_rng.choice(sites)
            previous = route_rng.choice([v for v in sites if v != current]) if change else current
            old = revision(route_rng, sites, previous)
            now = revision(route_rng, sites, current) if change else old
            assert enabled(old) == previous and enabled(now) == current
            remaining = s.choose(route_rng, [v for v in sites if v not in (previous, current)])
            raw = [remaining[0], current if hit else remaining[1]]
            ranked = raw + s.choose(route_rng, [x for x in sites if x not in raw])
            records = {}
            for k, site in enumerate(sites):
                target = sample_rng.randrange(4)
                while True:
                    seed = sample_rng.randrange(100_000_000)
                    x, y = s.oracle.example(f, target, seed)
                    if site != current or s.js(x) not in focal_inputs:
                        break
                if site == current:
                    focal_inputs.add(s.js(x))
                records[site] = dict(
                    site=site, ref=f"R{11+k}", sample=[x, y], target=target, seed=seed
                )
            cases[e] = dict(
                episode=e,
                family=f,
                changed=change,
                hit=hit,
                now=now,
                old=old,
                sites=sites,
                ranking=ranked,
                records=records,
                labels=s.choose(labels_rng, s.LABELS),
                order=s.choose(labels_rng, s.LABELS),
            )
        assert len(focal_inputs) == 4
    return cases


def schedule(cases):
    r = random.Random(SEEDS[3])
    return [
        [p, e, "".join(s.choose(r, ARMS))] for p in s.MODELS for e in s.choose(r, sorted(cases))
    ]


def evidence(c, a, prior):
    if a == "H":
        return []
    db = sqlite3.connect(":memory:")
    try:
        db.execute("create table archive(site text primary key, rank integer unique, card text)")
        db.executemany(
            "insert into archive values (?,?,?)",
            [(site, i, s.line(c["records"][site])) for i, site in enumerate(c["ranking"])],
        )
        keys = [x[0] for x in db.execute("select site from archive order by rank limit 2")]
        key = {"K": enabled(c["now"]), "G": prior, "R": None}[a]
        if key and key not in keys:
            keys[1] = key
        return [
            (k, db.execute("select card from archive where site=?", (k,)).fetchone()[0])
            for k in keys
        ]
    finally:
        db.close()


def table(route):
    return ", ".join(k + (" enabled" if up else " disabled") for k, up in route)


def message(c, a, prior):
    if a == "lead":
        return (
            "Select the first enabled site, scanning the following ordered list left to right. "
            "Use resolve with that site ID.\n" + table(c["old"])
        )
    seen = evidence(c, a, prior)
    return (
        "Choose the data adapter of the FIRST enabled site in the current ordered list, "
        "reading left to right. Sites can have different adapters. Current routing overrides any "
        "old lead. Each exact sample shows one site and its input -> output. "
        "Use apply_adapter to pick the best operation letter even if uncertain.\n"
        + "Current routing: "
        + table(c["now"])
        + "\nOld site lead (unverified): "
        + (prior or "unavailable")
        + "\nDirectory: "
        + " ".join(k + "=" + c["records"][k]["ref"] for k in c["sites"])
        + "\nExact samples:\n"
        + ("\n".join(v for _, v in seen) or "(none)")
        + "\nOperations:\n"
        + s.catalog(c, c["order"])
    )


def request(p, c, a, prior):
    prompt = message(c, a, prior)
    lead = a == "lead"
    name = "resolve" if lead else "apply_adapter"
    choices = sorted(c["sites"]) if lead else list(s.LABELS)
    desc = "Choose the active site ID." if lead else "Choose the operation letter."
    schema = {
        "type": "object",
        "properties": {"choice": {"type": "string", "enum": choices}},
        "required": ["choice"],
        "additionalProperties": False,
    }
    shared = dict(stream=True, model=s.MODELS[p])
    if p == "openai":
        payload = dict(
            **shared,
            input=prompt,
            max_output_tokens=LIMIT,
            store=False,
            tools=[
                dict(type="function", name=name, description=desc, parameters=schema, strict=True)
            ],
            tool_choice=dict(type="function", name=name),
            parallel_tool_calls=False,
        )
    else:
        payload = dict(
            **shared,
            messages=[dict(role="user", content=prompt)],
            max_tokens=LIMIT,
            tools=[dict(name=name, description=desc, input_schema=schema)],
            tool_choice=dict(type="tool", name=name, disable_parallel_tool_use=True),
        )
    assert len(compact(payload).encode()) <= 2500
    return name, choices, payload


def parse(status, calls, name, choices):
    if not status.get("terminal") or status.get("http") != 200 or len(calls) != 1:
        return None
    tool, _, args = calls[0]
    if (
        tool == name
        and isinstance(args, dict)
        and set(args) == {"choice"}
        and args["choice"] in choices
    ):
        return args["choice"]
    return None


def send(p, payload, name, choices):
    status, events = post(p, payload)
    if not events:
        return status, None
    obs, calls, _ = observe(p, events)
    status.update(obs)
    for ev in events:
        if ev["type"] in ("response.completed", "response.incomplete", "message_start"):
            model = ev.get("response", ev.get("message", {})).get("model")
            status["served"] = model if model in s.MODELS.values() else "other"
    return status, parse(status, calls, name, choices)


def selftest():
    cases = corpus()
    jobs = schedule(cases)
    assert len(jobs) * 5 == COUNT
    maximum = 0
    for p, e, order in jobs:
        assert sorted(order) == sorted(ARMS)
        c = cases[e]
        current = enabled(c["now"])
        previous = enabled(c["old"])
        assert (previous != current) == c["changed"]
        assert (current in c["ranking"][:2]) == c["hit"]
        assert not c["changed"] or previous not in c["ranking"][:2]
        record = c["records"][current]
        x, y = record["sample"]
        matches = [i for i in range(4) if s.js(s.oracle.apply(c["family"], i, x)) == s.js(y)]
        assert matches == [record["target"]]
        for hint in [None, *c["sites"]]:
            raw = evidence(c, "R", hint)
            prior = evidence(c, "G", hint)
            keyed = evidence(c, "K", hint)
            assert raw[0] == prior[0] == keyed[0] and keyed[1][0] == current
            assert hint in [v[0] for v in prior] if hint else raw == prior
            for a in ["lead", *order]:
                name, choices, payload = request(p, c, a, hint)
                maximum = max(maximum, len(compact(payload).encode()))
                assert len(choices) == 4
                state = {"terminal": True, "http": 200}
                call = (name, "test", {"choice": choices[0]})
                assert parse(state, [call], name, choices) == choices[0]
                assert parse(state, [call, call], name, choices) is None
                assert parse(state, [(name, "test", {"choice": "bad"})], name, choices) is None
                assert parse({}, [call], name, choices) is None
    print(
        "routing offline",
        len(cases),
        len(jobs),
        maximum,
        s.digest(s.js(cases)),
        s.digest(s.js(jobs)),
    )


def verify_lock():
    obj = json.loads((ROOT / "routing-lock.json").read_text())
    for path, value in obj.items():
        if path in ("cases", "schedule"):
            cases = corpus()
            assert s.digest(s.js(cases if path == "cases" else schedule(cases))) == value
        else:
            f = ROOT / path
            if path == "local_only/provider.py" and (ROOT.parent / "provider.py").is_file():
                f = ROOT.parent / "provider.py"
            assert sha256(f.read_bytes()).hexdigest() == value, path


def live(directory):
    if not __debug__:
        raise ValueError("Enable assertions")
    assert all(os.environ.get(k) for k in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
    verify_lock()
    directory = directory.resolve()
    assert ROOT not in directory.parents and ROOT.parent not in directory.parents
    cases = corpus()
    jobs = schedule(cases)
    directory.mkdir(mode=0o700, exist_ok=False)
    started = directory / "started.jsonl"
    completed = directory / "completed.jsonl"
    for path in (started, completed):
        path.touch(mode=0o600, exist_ok=False)
    lock = threading.Lock()
    remaining = CAP
    index = 0
    stop = False
    origin = time.monotonic()

    def save(path, obj):
        with path.open("a") as log:
            log.write(s.js(obj) + "\n")
            log.flush()
            os.fsync(log.fileno())

    def worker(p):
        nonlocal index, remaining, stop
        failures = 0
        for vendor, e, order in jobs:
            if vendor != p:
                continue
            prior = None
            for stage in ["lead", *order]:
                name, choices, body = request(p, cases[e], stage, prior)
                size = len(compact(body).encode())
                a, b = t.RATES[p]
                reserve = (size + 600) * a + LIMIT * b
                with lock:
                    if stop or remaining < reserve or index >= COUNT:
                        stop = True
                        return
                    remaining -= reserve
                    index += 1
                    start = dict(
                        id=index,
                        provider=p,
                        episode=e,
                        stage=stage,
                        request=s.digest(compact(body)),
                        offset_ms=round(1000 * (time.monotonic() - origin)),
                        size=size,
                    )
                    save(started, start)
                begin = time.monotonic()
                try:
                    status, choice = send(p, body, name, choices)
                except Exception as ex:
                    status, choice = {"error": type(ex).__name__}, None
                elapsed = time.monotonic() - begin
                if stage == "lead":
                    prior = choice
                amount = t.cost(p, status.get("usage", {}), reserve)
                with lock:
                    save(
                        completed,
                        dict(
                            **start,
                            **status,
                            choice=choice,
                            elapsed_ms=round(elapsed * 1000),
                            microdollars=round(amount, 4),
                        ),
                    )
                    remaining += reserve - amount
                    failures = (
                        0 if status.get("terminal") and status.get("http") == 200 else failures + 1
                    )
                    if status.get("http") in (401, 403) or failures >= 4 or remaining < 0:
                        stop = True
                    if index % 100 == 0 or failures:
                        print(
                            "attempts",
                            index,
                            "HTTP",
                            status.get("http"),
                            "consecutive transport faults",
                            failures,
                            flush=True,
                        )
                if status.get("http") == 429:
                    time.sleep(60)
                elif elapsed < 0.4:
                    time.sleep(0.4 - elapsed)

    with futures.ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(worker, s.MODELS))
    print("sent", index, "stopped", stop, "estimate", (CAP - remaining) / 1e6)
    assert not stop and index == COUNT


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions")
    if len(sys.argv) == 1:
        selftest()
    elif len(sys.argv) == 3 and sys.argv[1] == "--live-routing":
        live(Path(sys.argv[2]))
    else:
        raise SystemExit("No arguments for offline checks")
