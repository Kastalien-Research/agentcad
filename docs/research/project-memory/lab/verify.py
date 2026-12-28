"""Offline verification. Runs only checked-in local examples on synthetic inputs."""

from pathlib import Path
import json
import sys
import os
import hashlib
import re
import shutil
import sqlite3
import subprocess
import tempfile

LAB = Path(__file__).resolve().parent
E = LAB.parent / "evidence"
ROOT = LAB.parents[3]
PY = sys.executable
NODE = shutil.which("node")
assert NODE and __debug__ and sys.version_info >= (3, 11)
assert sqlite3.sqlite_version_info >= (3, 43)
assert (ROOT / "src/celld/domain/reducer.ts").is_file()
env = {
    k: v
    for k, v in os.environ.items()
    if k in ("PATH", "LANG", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT")
}
env.update(PYTHONDONTWRITEBYTECODE="1", PYTHONHASHSEED="0")


def read(file):
    return json.loads(file.read_text())


def invoke(src, *args, cwd=None):
    exe = [PY, "-B"] if src.suffix == ".py" else [NODE, "--no-warnings"]
    return subprocess.check_output(
        [*exe, str(src), *map(str, args)], cwd=cwd or LAB, env=env, text=True, timeout=120
    )


def compare(src, *args, cwd=None, expected=None):
    observed = json.loads(invoke(src, *args, cwd=cwd))
    saved = read(expected or src.with_suffix(".json"))
    if isinstance(saved, dict) and "sqlite" in saved:
        observed.pop("sqlite")
        saved.pop("sqlite")
    assert observed == saved, src.name
    print("matched", src.name)


def beacon():
    # Only parse the audited, hash-pinned Beacon archive. No shell evaluation.
    text = (E / "beacon/spec.md").read_text()
    assert (
        hashlib.sha256(text.encode()).hexdigest()
        == "99f30f735e3a46d75406514aac596e3e31975877fdd613bf0f2dcecd9cd9fb62"
    )
    ddl = text.split("\n```sql\n", 1)[1].split("\n```", 1)[0]
    assert (
        hashlib.sha256(ddl.encode()).hexdigest()
        == "1ba858382dd682241736a5caca33062f085f082712cb4882f6b085bf5d01b8ee"
    )
    blocks = re.findall(
        r"```sh\n(.*?)\n```", text.split("## Appendix: reproducible scripts")[1], re.S
    )
    assert len(blocks) == 7
    results = []
    for index, block in enumerate(blocks, 1):
        allrows = []
        for part in re.findall('sqlite3 :memory: "\\n(.*?)\\n"', block, re.S):
            # Match the sqlite3 CLI. FTS writes may be deferred until COMMIT.
            db = sqlite3.connect(":memory:", isolation_level=None)
            sql = ""
            for char in part.replace(r"\"", '"').replace(r"\$", "$"):
                sql += char
                if char != ";" or not sqlite3.complete_statement(sql):
                    continue
                try:
                    allrows.extend(db.execute(sql).fetchall())
                except sqlite3.IntegrityError as ex:
                    assert index == 3 and "EVENT_IMMUTABLE" in str(ex)
                    break
                sql = ""
            db.close()
        assert allrows, index
        results.append(allrows)
    assert any("missing 1" in str(x) for x in results[0])
    assert results[1][0][-1] == "1,2,5"
    assert results[2][-1][-1] == "1=original 2=second 3=third"
    assert abs(results[3][-1][-1] - 1004.3) < 0.1
    assert results[4][0][-1] == results[4][2][-1] != results[4][1][-1]
    assert results[5][0][-1] > 0 and results[5][1][-1] == 0
    assert results[6][-1][-1] == 20
    print("Beacon E1–7 selected invariants matched")
    js = re.findall(r"```js\n(.*?)\n```", text.split("## Appendix: reproducible scripts")[1], re.S)
    assert len(js) == 2

    def evaluate(s):
        return json.loads(
            subprocess.check_output(
                [
                    NODE,
                    "--input-type=module",
                    "-e",
                    "console.log(JSON.stringify(await (" + s + ")()))",
                ],
                env=env,
                text=True,
                timeout=120,
            )
        )

    assert [r["match"] for r in evaluate(js[0])] == [False, True, True, True, False, False]
    assert evaluate(js[1]) == text.split("```text\n")[-1].split("\n```")[0].splitlines()
    print("Beacon E8–9 matched including unpaired legacy simulation")


def check():
    for filename, expected in read(E / "digests.json").items():
        assert (
            hashlib.sha256((E / filename).read_bytes()).hexdigest() == expected["archived"]
        ), filename
    print("All archived document digests match")
    for name in ("fixture.py", "replay.py", "mixing.py", "provider.py"):
        out = invoke(LAB / name, "check" if name == "fixture.py" else "--check")
        print(name, out.strip().splitlines()[-1])
    for file in (
        "admission.py",
        "continuity.py",
        "editions.py",
        "snapshot.py",
        "slots.py",
        "mixing.py",
        "hub-contract.mjs",
    ):
        compare(LAB / file)
    with tempfile.TemporaryDirectory() as d:
        atlas = json.loads(invoke(E / "atlas/probe.mjs", cwd=d))
        orig = read(E / "atlas/observed.json")
        for k in ("crash", "replication", "allowedFilter", "sql", "syntheticRanking"):
            assert atlas[k] == orig[k], k
        print("Atlas deterministic checks matched, local timings excluded")
        compare(E / "cascade/probe.py", expected=E / "cascade/result.json", cwd=d)
        compare(E / "gateway-review/probe.py", expected=E / "gateway-review/results.json", cwd=d)
        v = E / "beacon-review"
        compare(v / "baseline.py")
        compare(v / "schema-probe.py", E / "beacon/spec.md")
        shutil.copyfile(v / "crash-probe.py", Path(d) / "crash-probe.py")
        compare(Path(d) / "crash-probe.py", E / "beacon/spec.md", expected=v / "crash-probe.json")
        compare(v / "paired.mjs")
        compare(v / "pin-probe.mjs", cwd=ROOT)
    beacon()
    # Verify the recorded summaries, not live network or client execution.
    for suffix, last in [
        ("", ("response.completed", "message_stop")),
        ("-faults", ("response.output_item.done", "content_block_stop")),
    ]:
        data = read(LAB / ("wire" + suffix + ".json"))
        assert [x["client"] for x in data] == ["codex", "claude"]
        for row, event in zip(data, last):
            assert row["status"] == 0 and row["terminal_marker"] and row["lookup_receipts"] == 1
            first, second = row["requests"]
            assert first["last_sent"] == event and first["user_marker"] and first["lookup_schema"]
            assert not first["matched_result"] and second["matched_result"]
    compact = read(LAB / "compact.json")
    assert [x["client"] for x in compact] == ["codex", "claude"]
    for row in compact:
        assert row["verified_lookups"] == 1
        assert all(p["status"] == 0 and not p["insufficient"] for p in row["processes"])
        events = row["events"]
        assert events[0]["original"] and not events[0]["summary"]
        assert any(
            e["phase"] == "summary_request" and e["tool_value"] and e["call_id"]
            for e in events[:-1]
        )
        last = events[-1]
        assert last["summary"] and not last["tool_value"] and not last["call_id"]
        assert last["original"] == (row["client"] == "codex")
        assert last["continued"] == (row["client"] == "claude")
        assert any(p["explicit_boundary"] for p in row["processes"]) == (row["client"] == "claude")
    quality = LAB / "quality"
    # Final observed dataset, recorded back to the coordination channel after grading.
    assert hashlib.sha256(
        (quality / "replication-observations.jsonl").read_bytes()
    ).hexdigest() == ("f22c4395b13c83c243370837ba9cbe539e1ab3c999e7c7a357ff9dfc706016c0")
    assert hashlib.sha256((quality / "replication-lock.json").read_bytes()).hexdigest() == (
        "2d38fe08f85daf89bf37be6d50e6d9ae18fe1b504a91522c9e0de6ef1a9c6738"
    )
    print(invoke(quality / "study.py").strip())
    print(invoke(quality / "methods/analysis.py", "--self-test").strip())
    print(invoke(quality / "report.py").strip())
    print(invoke(quality / "routing.py").strip())
    print(invoke(quality / "routing_score.py", "--self-test").strip())
    print(invoke(quality / "routing_score.py").strip())
    print(invoke(quality / "crosscheck.py").strip())
    invoke(quality / "blind/audit.py", "--self-test")
    print(invoke(quality / "replication.py").strip())
    print(invoke(quality / "replication_score.py").strip())
    for flag, count in [("--routing", 48), ("--replication", 240)]:
        viewer = invoke(quality / "explore.py", flag)
        marker = '<script type="application/json" id="exp-data">'
        parsed = json.loads(viewer.split(marker, 1)[1].split("</script>", 1)[0])
        assert len(parsed["cases"]) == count and "%%DATA%%" not in viewer
        assert all(set(c["responses"]) == set(parsed["models"]) for c in parsed["cases"])
    print("Both standalone dataset views built")
    subprocess.run(
        [PY, "-B", "-m", "unittest", "test_oracle"],
        cwd=quality / "grader",
        env=env,
        check=True,
        timeout=120,
    )
    providers = read(LAB / "provider.json")
    assert [r["provider"] for r in providers] == ["openai", "anthropic"]
    for item in providers:
        assert (
            item["exact_return"] and item["linked_submission"] and item["independent_lookup"] == 1
        )
        assert [t["tool_calls"] for t in item["attempts"]] == [1, 0]
        assert all(t["terminal"] and t["http"] == 200 for t in item["attempts"])
    print("Recorded boundary summaries consistent. No clients or live providers invoked.")


if __name__ == "__main__":
    check()
