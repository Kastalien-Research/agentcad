"""Five fresh blocks of the routing design. No credentials or calls in offline mode."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
import threading
import time
import routing as r
import study as s
import trial as t

ROOT = Path(__file__).resolve().parent
COUNT = 2400
CAP = 4_000_000  # estimated microdollars
FIELDS = "id block provider episode stage request size offset_ms elapsed_ms http terminal frames served tool_calls usage microdollars choice error".split()


def design():
    # The original seed-dependent functions run unmodified. Build all inputs
    # before starting workers, then restore the original module binding.
    seeds = json.loads((ROOT / "replication-seeds.json").read_text())
    assert len(seeds) == 5 and all(len(x) == 4 for x in seeds)
    assert len(set(sum(seeds, [])).union(r.SEEDS)) == 24
    prev = r.SEEDS
    cases = {}
    slots = []
    try:
        for block, values in enumerate(seeds):
            r.SEEDS = tuple(values)
            batch = r.corpus()
            prefix = "b" + str(block) + "-"
            for p, e, order in r.schedule(batch):
                slots.append([block, p, prefix + e, order])
            for e, c in batch.items():
                cases[prefix + e] = dict(c, episode=prefix + e)
    finally:
        r.SEEDS = prev
    assert len(cases) == 240 and len(slots) == 480
    assert len({(e, p) for b, p, e, o in slots}) == 480
    assert all(sorted(o) == sorted(r.ARMS) and e in cases and p in s.MODELS for b, p, e, o in slots)
    assert (
        len({s.js({k: v for k, v in c.items() if k != "episode"}) for c in cases.values()}) == 240
    )
    counts = Counter((c["family"], c["changed"], c["hit"]) for c in cases.values())
    assert len(counts) == 48 and set(counts.values()) == {5}
    return cases, slots


def reserve(provider, n):
    a, b = t.RATES[provider]
    return (n + 600) * a + r.LIMIT * b


def verify(cases, slots):
    r.verify_lock()
    for name, digest in json.loads((ROOT / "replication-lock.json").read_text()).items():
        if name in ("cases", "schedule"):
            observed = s.digest(s.js(cases if name == "cases" else slots))
        else:
            location = ROOT / name
            if name == "local_only/provider.py" and (ROOT.parent / "provider.py").is_file():
                location = ROOT.parent / "provider.py"
            observed = sha256(location.read_bytes()).hexdigest()
        assert observed == digest, name


def preflight(cases, jobs):
    ceiling = 0
    largest = 0
    for block, p, e, order in jobs:
        c = cases[e]
        site = r.enabled(c["now"])
        assert c["changed"] == (site != r.enabled(c["old"]))
        assert (site in c["ranking"][:2]) == c["hit"]
        assert not c["changed"] or r.enabled(c["old"]) not in c["ranking"][:2]
        rec = c["records"][site]
        x, y = rec["sample"]
        assert [i for i in range(4) if s.js(s.oracle.apply(c["family"], i, x)) == s.js(y)] == [
            rec["target"]
        ]
        for a in ["lead", *order]:
            lengths = []
            for lead in [None, *c["sites"]]:
                name, choices, body = r.request(p, c, a, lead)
                n = len(r.compact(body).encode())
                assert n <= 2500 and len(choices) == 4
                lengths.append(n)
            largest = max(largest, *lengths)
            ceiling += reserve(p, max(lengths))
    assert ceiling <= CAP
    print(
        "All payload variants checked. Max bytes",
        largest,
        "sum of maximum reservations USD",
        round(ceiling / 1e6, 6),
    )


def record(path, obj):
    with path.open("a") as f:
        f.write(s.js(obj) + "\n")
        f.flush()
        os.fsync(f.fileno())


def run_live(directory):
    if not __debug__:
        raise ValueError("Enable assertions")
    directory = directory.resolve()
    assert ROOT not in directory.parents and ROOT.parent not in directory.parents
    assert not directory.exists()
    cases, slots = design()
    verify(cases, slots)
    preflight(cases, slots)
    assert all(os.environ.get(k) for k in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
    directory.mkdir(mode=0o700, exist_ok=False)
    starts = directory / "started.jsonl"
    ends = directory / "completed.jsonl"
    for f in [starts, ends]:
        f.touch(mode=0o600, exist_ok=False)
    lock = threading.Lock()
    origin = time.monotonic()
    counter = 0
    remaining = CAP
    halted = False

    def worker(p):
        nonlocal counter, remaining, halted
        failures = 0
        for block, provider, e, arms in slots:
            if provider != p:
                continue
            lead = None
            for a in ["lead", *arms]:
                name, choices, payload = r.request(p, cases[e], a, lead)
                wire = r.compact(payload)
                size = len(wire.encode())
                allowance = reserve(p, size)
                with lock:
                    if halted or remaining < allowance or counter >= COUNT:
                        halted = True
                        return
                    counter += 1
                    remaining -= allowance
                    row = dict(
                        id=counter,
                        block=block,
                        provider=p,
                        episode=e,
                        stage=a,
                        request=s.digest(wire),
                        size=size,
                        offset_ms=round(1000 * (time.monotonic() - origin)),
                    )
                    record(starts, row)
                begin = time.monotonic()
                try:
                    status, value = r.send(p, payload, name, choices)
                except Exception as ex:
                    status, value = {"error": type(ex).__name__}, None
                if a == "lead":
                    lead = value
                elapsed = time.monotonic() - begin
                charge = t.cost(p, status.get("usage", {}), allowance)
                ok = status.get("terminal") and status.get("http") == 200
                failures = 0 if ok else failures + 1
                with lock:
                    record(
                        ends,
                        dict(
                            **row,
                            **status,
                            choice=value,
                            elapsed_ms=round(elapsed * 1000),
                            microdollars=round(charge, 4),
                        ),
                    )
                    remaining += allowance - charge
                    if (
                        failures >= 4
                        or status.get("http") in (401, 403)
                        or remaining < 0
                        or status.get("served") not in (None, s.MODELS[p])
                        or ok
                        and status.get("served") != s.MODELS[p]
                    ):
                        halted = True
                    if row["id"] % 250 == 0 or failures or halted:
                        print(
                            "completed attempt",
                            row["id"],
                            "status",
                            status.get("http"),
                            "fault streak",
                            failures,
                            flush=True,
                        )
                    if halted:
                        return
                if status.get("http") == 429:
                    time.sleep(60)
                elif elapsed < 0.4:
                    time.sleep(0.4 - elapsed)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(worker, s.MODELS))
    print(
        "started",
        counter,
        "halt",
        halted,
        "nominal dollars including retained reservations",
        round((CAP - remaining) / 1e6, 7),
    )
    assert not halted and counter == COUNT


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions")
    if len(sys.argv) == 1:
        cases, jobs = design()
        verify(cases, jobs)
        preflight(cases, jobs)
    elif len(sys.argv) == 3 and sys.argv[1] == "--live-replication":
        run_live(Path(sys.argv[2]))
    else:
        raise SystemExit("No arguments for preflight, with zero API calls")
