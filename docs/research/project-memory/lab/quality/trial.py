"""Fixed provider comparison. Default is a complete offline dry run, with no keys.
Only trusted synthetic cases and static instructions go to the opted-in providers.
"""

import collections
import concurrent.futures as cf
import json
import os
from pathlib import Path
import re
import sys
import threading
import time

import study
from study import (
    corpus,
    plan,
    render,
    follow,
    requested,
    handoff,
    predict,
    prediction,
    normalize,
    reduce_text,
    js,
    digest,
)

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
if not (HERE.parent / "provider.py").is_file():
    sys.path.insert(0, str(HERE / "local_only"))
from provider import post, observe, compact

CAP = 3_000_000  # microdollars at nominal rates
MAX_REQUESTS = 1920
RATES = {"openai": (0.2, 1.25), "anthropic": (1, 5)}
CONCURRENCY = 3
MAXLEN = 2500


def body(p, text, limit):
    args = dict(model=study.MODELS[p], stream=True)
    if p == "openai":
        return dict(**args, input=text, store=False, max_output_tokens=limit)
    return dict(**args, messages=[{"role": "user", "content": text}], max_tokens=limit)


def clean(stage, raw):
    if stage == "handoff":
        return reduce_text(raw)
    if stage == "prior":
        return prediction(raw)
    v = normalize(raw)
    return v if re.fullmatch(r"(?:USE [JKMP](?: R[0-9]{2})?|HOLD|READ R[0-9]{2})", v) else "INVALID"


def cost(p, u, reserve):
    if "input_tokens" not in u or "output_tokens" not in u:
        return reserve
    a, b = RATES[p]
    return (
        a
        * (
            u["input_tokens"]
            + u.get("cache_creation_input_tokens", 0) * 2
            + u.get("cache_read_input_tokens", 0)
        )
        + b * u["output_tokens"]
    )


def serve(p, request):
    status, events = post(p, request)
    if not events:
        return status, ""
    answer, calls, raw = observe(p, events)
    status.update(answer)
    for ev in events:
        if ev["type"] in ("response.completed", "response.incomplete", "message_start"):
            tag = ev.get("response", ev.get("message", {})).get("model", "")
            if re.fullmatch("[a-zA-Z0-9._-]{1,80}", tag):
                status["served"] = tag
    if not status.get("terminal") or calls:
        return status, ""
    return status, raw


class Trial:
    def __init__(self, live=False, out=None):
        self.live = live
        self.dir = out
        self.lock = threading.Lock()
        self.rows = {}
        self.serial = 0
        self.spent = 0.0
        self.reserved = 0.0
        self.next = {p: 0.0 for p in RATES}
        self.fails = collections.Counter()
        self.stop = False
        self.maxlen = 0
        self.start = time.monotonic()
        if live:
            out.mkdir(mode=0o700, parents=True, exist_ok=False)
            (out / "started.jsonl").touch(mode=0o600, exist_ok=False)
            (out / "events.jsonl").touch(mode=0o600, exist_ok=False)

    def save(self, file, record):
        if self.live:
            with (self.dir / file).open("a") as f:
                f.write(js(record) + "\n")
                f.flush()
                os.fsync(f.fileno())

    def ask(self, p, e, stage, text, fake=""):
        limit = 112 if stage == "handoff" else 32
        payload = body(p, text, limit)
        n = len(compact(payload).encode())
        assert n <= MAXLEN
        ident = (p, e, stage)
        a, b = RATES[p]
        reserve = (n + 260) * a + limit * b
        while True:
            with self.lock:
                if self.stop:
                    return ""
                wait = self.next[p] - time.monotonic() if self.live else 0
                if wait <= 0:
                    if self.spent + self.reserved + reserve > CAP or self.serial >= MAX_REQUESTS:
                        self.stop = True
                        return ""
                    self.next[p] = time.monotonic() + 0.38
                    self.reserved += reserve
                    self.serial += 1
                    assert ident not in self.rows
                    self.rows[ident] = None
                    self.maxlen = max(self.maxlen, n)
                    row = dict(
                        id=self.serial,
                        provider=p,
                        episode=e,
                        stage=stage,
                        prompt=digest(text),
                        bytes=n,
                        limit=limit,
                        offset_ms=round(1000 * (time.monotonic() - self.start)),
                    )
                    self.save("started.jsonl", row)
                    break
            time.sleep(min(wait, 1))
        begin = time.monotonic()
        if self.live:
            try:
                result, value = serve(p, payload)
            except Exception as ex:
                result, value = {"error": type(ex).__name__}, ""
        else:
            result, value = {
                "terminal": True,
                "http": 200,
                "usage": {"input_tokens": n // 3, "output_tokens": limit},
            }, fake
        valid = result.get("terminal") and result.get("http") == 200
        answer = clean(stage, value) if valid else ""
        fee = cost(p, result.get("usage", {}), reserve)
        data = dict(
            **row,
            **result,
            response=answer,
            charge_upper_or_estimate=round(fee, 4),
            elapsed_ms=round(1000 * (time.monotonic() - begin)),
        )
        with self.lock:
            self.spent += fee
            self.reserved -= reserve
            self.rows[ident] = data
            self.save("events.jsonl", data)
            if valid:
                self.fails[p] = 0
            else:
                self.fails[p] += 1
                if self.live:
                    print(
                        "transport",
                        p,
                        result.get("http", result.get("error", "no terminal")),
                        row["id"],
                        flush=True,
                    )
                if result.get("http") == 429:
                    self.next[p] = time.monotonic() + 60
                if self.fails[p] >= 4 or result.get("http") in (401, 403):
                    self.stop = True
            if self.live and self.serial % 100 == 0:
                print(
                    "started",
                    self.serial,
                    "nominal dollars including unresolved estimates",
                    round(self.spent / 1e6, 5),
                    flush=True,
                )
        return answer

    def episode(self, p, c, arms):
        e = c["episode"]
        old = c["records"][c["prior"]]
        target = c["records"][c["current"]]
        label = c["labels"][target["target"]]
        summary = self.ask(p, e, "handoff", handoff(c), "x" * 180)
        prior = self.ask(p, e, "prior", predict(c), c["labels"][old["target"]])
        prior = prior or "?"
        for slot in arms:
            a = slot["arm"]
            pr = render(c, a, summary, prior)
            correct = "USE " + label + " " + target["ref"]
            ans = self.ask(p, e, a, pr, "READ " + target["ref"] if a in study.LOOKUP else correct)
            key = requested(ans)
            if key and a in study.LOOKUP:
                self.ask(p, e, a + "2", follow(c, pr, key), correct)

    def run(self):
        cases = corpus()
        schedule = plan(cases)
        tasks = collections.defaultdict(list)
        for t in schedule:
            tasks[t["provider"], t["episode"]].append(t)
        assert len(tasks) == 192
        with (
            cf.ThreadPoolExecutor(max_workers=CONCURRENCY) as left,
            cf.ThreadPoolExecutor(max_workers=CONCURRENCY) as right,
        ):
            jobs = []
            for (p, e), arms in tasks.items():
                pool = left if p == "openai" else right
                jobs.append(pool.submit(self.episode, p, cases[e], arms))
            for task in jobs:
                task.result()
        assert all(self.rows.values())
        print(
            "finished",
            self.serial,
            "largest request",
            self.maxlen,
            "nominal dollars or reserved",
            round(self.spent / 1e6, 7),
            "stopped",
            self.stop,
            flush=True,
        )
        if not self.live:
            assert self.serial == MAX_REQUESTS and not self.stop
        return list(self.rows.values())


def live(out):
    if not __debug__:
        raise ValueError("Assertions required")
    if (
        HERE in out.resolve().parents
        or HERE.parent in out.resolve().parents
        and (HERE.parent / "provider.py").exists()
    ):
        raise ValueError("Use an external private directory")
    if not all(os.environ.get(k) for k in ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]):
        raise ValueError("Needs separate provider credentials")
    Trial(True, out).run()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--live-study":
        live(Path(sys.argv[2]))
    elif len(sys.argv) == 1:
        Trial().run()
    else:
        raise SystemExit("Run with no arguments for the offline dry run.")
