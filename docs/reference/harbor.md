# Matched Harbor evaluations

How often does an agent leave the right policy on disk, and how much work
does that take? Compare a stock native client with the same client working
through Unicomplex. The [runner](../../evals/harbor/run.py) writes local
[Harbor tasks](https://docs.harborframework.com/tasks/overview), runs one
Harbor job per pair and reads the individual trial results back.

See the [first pilot and trial data](../../evals/harbor/results/README.md)
for outcomes and measured overhead on both clients.

[Experiment 01](recovery.md) uses the same native execution boundary to
measure the value of knowing which records a correction affects. It has a
separate dataset, verifier, spending checkpoint and analysis.

## Run the controls

Use Python 3.13, Node 22.13 or newer, pnpm and Docker Compose. Put the
environment and run directories outside the checkout. Each run needs a new
directory. The following commands start from the Unicomplex repository root.

```sh
pnpm install --frozen-lockfile
pnpm test:harbor
work="$(mktemp -d)"
uv venv --python 3.13 "$work/env"
py="$work/env/bin/python"
uv pip install --python "$py" -r evals/harbor/requirements.txt
"$py" evals/harbor/run.py smoke --out "$work/controls"
```

The offline test suite needs neither Harbor nor Docker. The smoke run uses
Harbor's built-in oracle and no-op against every grader. Require 1 and 0
respectively. Inspect a failure before spending model quota. To generate
the dataset alone, use `prepare --out "$work/build"`. Each directory under
`tasks/` contains the instruction, environment, solution, verifier and
publication schedule. Ordinary Harbor agents in the grading container do
not receive the native checkout or the timed publication.

## Run the clients

**Live trials use real model quota.** Prepare the default profile and guest
logins using [the SandVault instructions](sandvault-workers.md#prepare-the-mac).
Use an Apple Silicon Mac with the Docker engine running. Build the wiki
with `pnpm build:wiki` if you skipped the offline tests. There is no need to
install plugins, enroll this repository or switch the standing Hub.

```sh
# One pair with one native client
"$py" evals/harbor/run.py live --task settlement --client codex --out "$work/pair"
# Full pilot with both clients
"$py" evals/harbor/run.py live --out "$work/pilot"
# Recompute the paired report without launching anything
"$py" evals/harbor/run.py report --out "$work/pilot"
```

Choose `--client codex` or `--client claude` to limit the run. Repeat
`--task` to select specific cases. The full pilot assigns one pair per
case per client, ten pairs in all. Arms alternate first position across
cases and clients. Trials run serially, with no automatic retries. Each
client invocation has a 180 second limit. Harbor allows 600 seconds for
the host adapter, including startup, observation and cleanup.

The [external agents](https://docs.harborframework.com/agents/custom-agents)
launch native binaries only inside the verified SandVault account. Harbor
uses Docker for offline grading. A managed trial also creates a private,
authenticated loopback Hub on a fresh port with its own Compose project,
key, volumes and enrollment. The host owns the Hub key. Only the fixture
commit goes to the guest. The runner removes its own project resources
after a normal run. Keep run directories private. Native session histories
can persist under the guest account. Worktrees in one SandVault profile
are suitable for cooperative agents and share that account's filesystem.

The stock adapter runs the guest CLI with the same built-in editing tools,
account, native permissions and memory restrictions, without Unicomplex
instructions, hooks or MCP. The managed adapter uses the production
supervisor and its normal operational instructions. Both arms use the same
user objective and base commit and get a fresh session. A second turn
resumes that session. Native clients select their configured models. The
report rejects mismatched client versions, model identifiers, objectives,
commit, publication, time limit, reused sessions and incomplete trials.
A failed native launch has no host or Linux fallback.

## Pilot protocol

| Cases | Both arms | Unicomplex adds |
| --- | --- | --- |
| `dispatch`, `retention` | A disabled policy and the same on-disk ledger, including rationale and reversal conditions | A host wiki seeded from that ledger, two overlapping module scopes and global decisions. Dispatch also has a superseded record. |
| `settlement`, `retry` | A draft, a deterministic producer changing the public contract between turns, and the same neutral final review | A leased consumer intent and the producer's real Hub change on a disjoint file. Only the shared contract can match. The normal supervisor reconciliation checks for a wakeup. |
| `metrics` | An unrelated publication between the two invoice turns | The same Hub path. The consumer should receive no impact or automatic wakeup. |

The first comparison measures the delivered wiki workflow including optional
manual reads. Correction trials have no wiki. They measure targeted propagation
after publication, with a scripted producer and a real recipient. This keeps
publication timing fixed. It cannot tell us how often a second model would
choose to report a disruptive change. The two arms always have the same
opportunity to inspect the new source. If no impact wakes the managed client,
it still gets the common review turn.

**Primary outcome.** Harbor scores the file data read from the guest. A
success requires the exact policy, schema and unchanged surrounding files.
Two-turn cases require both a correct draft and the correct policy after
publication. The verifier receives only the captured policies and scope
check. It never executes guest code. It cannot see which arm ran. A stale
final artifact fails even if the agent answered and acknowledged the change.

**Separate mechanism checks.** The host reads the saved decisions, checks
the entire held context and observes the unchanged file through release.
Claude Code echoes the held text in PostToolBatch. Codex exposes the next
PreModelRequest boundary and saved delivery state without echoing the
model-facing bytes. For corrections, count the contract match, wakeup,
source read, persisted channel reply and acknowledgment in order. The quiet
case checks for incorrect routing. Keep all matched outcomes, including
mechanism misses. These checks measure observable events, not comprehension.

**Analysis.** Compare within task and client. Count Unicomplex wins, ties
and losses and report the mean paired difference in percentage points by
family. Keep the quiet control separate. Count every planned pair and show
the range of possible effects if incomplete pairs all lost or all won.
These are missing-data bounds. This small synthetic pilot reuses tasks
across clients and cannot estimate a population effect or support adoption.
Timing and token counters describe this setup. Compare clients separately.
Client time includes native process startup and observation. Harbor agent
time also includes setup of the disposable project and teardown. Token
counts include cached inputs when available. Missing usage stays unknown.

## Inspect a run

- `plan.json` records the source revision, harness digest, ordered pairs
  and task fingerprints before the first trial.
- `jobs/<pair>/<trial>/` contains Harbor's config, lock, result, offline
  reward and logs. `agent/native.json` holds the guest binding, model,
  timing, file snapshots and ordered observations. `agent/submission.json`
  is the data given to the grader.
- `report.json` joins both arms, scores, costs in time and tool calls,
  mechanism checks and errors. An incomplete or invalid pair returns a
  nonzero exit. Keep the original directory and use a new one for reruns.
