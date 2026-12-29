# What survives a handoff?

This experiment tests whether a teammate can recover the right change, discuss
it in the affected task, and independently check the work that follows. The
strongest result was a failure in two real Unicomplex branches. Both passed
the selected check alone, and together they lost a large journal event in the
viewer. The same check passed after moving one boundary.

## Why test the pair?

[CooperBench](https://arxiv.org/abs/2601.13295) identifies communication
failures and incorrect expectations between coding agents. Unicomplex now
links each request to its change, routes it to the affected work and records
which question a reply answers. A receipt still cannot prove the code works.

[ParallACT](https://arxiv.org/abs/2611.00314) examines complementary and
contradictory assignments. Giving agents a channel recovered little of the
observed performance gap. A targeted reply should carry evidence each
side can check. It cannot settle incompatible requirements on its own.

[Passes Alone, Fails Together](https://arxiv.org/abs/2609.25396) isolates
failures caused by combining changes. The authors found very different
rates on constructed examples and already-merged pull requests. That
distinction matters here. The round-trip example tests the mechanism.
The viewer test examines an actual pair selected because the interfaces
looked risky. Neither estimates prevalence in a random repository.

## Reproduce a viewer regression

The [combined check](../reference/combined-checks.md) uses one trusted
checker on a merge base, each tip and the combined tree. It repeats the
check in reverse order. Use a checkout with the revisions below available
locally and the locked dependencies installed. The first command is expected
to exit 1 and the second to exit 0.

```sh
node scripts/check-combination.mjs 969dd5e 9e13e23 --check scripts/fixtures/viewer-journal.mjs
node scripts/check-combination.mjs 274117d 9e13e23 --check scripts/fixtures/viewer-journal.mjs
```

| Pair with viewer 9e13e23 | Base 3562e47 | Hub branch | Viewer branch | Combined |
| --- | --- | --- | --- | --- |
| 969dd5e | 2 passes | 2 passes | 2 passes | 2 failures |
| 274117d | 2 passes | 2 passes | 2 passes | 2 passes |

The fixture injects one synthetic 31,000-character message at the transport
boundary and runs the actual routed handler and HTTP handler. On revisions
with a viewer, the viewer's own `appendPage` must recover the entry. On
revisions without one the test checks the API can deliver all the bytes,
including via fragments. It does not launch a browser. An earlier pair
with 391e66c stopped at a README merge conflict before running any code.

The viewer advances by complete event sequence. It had no way to advance
past a fragment-only response. Moving the size budget to MCP Code Mode
restored whole HTTP events. The Docker regression separately compares a
real HTTP journal response to the same event assembled from MCP fragments.

### Replay after task completion

Running the entire test suite on c25e4b0 combined with 9e13e23 exposed
another difference. A viewer test used the current reducer to *create*
a notification after the target had finished. The old worker emitted this
event until the lease expired. The new one skips resolved and closed tasks.
Old journals still contain those events and must remain readable.

In a disposable checkout combining both branches, apply the
[test fixture](../../scripts/fixtures/viewer-late-impact.patch) once.
It checks for zero new matches, supplies the historical event captured
from 9e13e23 with the run's identifiers and time, and compares reducer
replay with the viewer. It keeps all the rendering assertions.

```sh
git apply --check scripts/fixtures/viewer-late-impact.patch
git apply scripts/fixtures/viewer-late-impact.patch
pnpm exec vitest run
```

The fixture affects only `frontend/model.test.mjs` in that combined
checkout. Carry the test change forward when integrating the two branches.
The standalone Hub branch does not include the viewer.

## Measure recovery and isolation

Run `pnpm test:celld:integration` with Docker and unused test ports. The
harness starts a private Hub, two cell nodes and MinIO. It retains run data
under `.tmp-hubdata/celld-it/<run>/` and removes its own stack. The
[black-box workload](../../scripts/check-handoff-load.mjs) also accepts
the port of a separate disposable Hub and a history length.

| Scripted trial | Observation |
| --- | --- |
| Main dad2a1b with 256 unrelated 2 KiB posts | 7 of 24 cold listeners succeeded. Process health remained green. |
| Candidate with 0, 256 and 1,024 posts | 24 of 24 cold listeners in each run. Two reports reached 20 listeners each. Four unmatched listeners received none. |
| Longest candidate run | 1,207 journal entries checked. All 40 acknowledgments persisted. A different agent could not resolve the blocked problem. |
| Stopped and competing watchers | The monitor recovered the question. Two simultaneous queue watchers delivered one linked reply to a recording executable. |
| Disjoint Git edits | A targeted recipient reproduced the failure, retained two decimal digits, reran the check and saved the replacement receipt. The author independently reproduced the saved result. A third task stayed quiet. |

These are individual trials on a developer machine. Disk pressure differed
between runs. One early candidate run also hit HTTP 507 during a write.
Do not infer a general throughput or productivity improvement from these
counts. Check storage capacity and the write path if the deployment fails.
`/health/coordination` checks the deployed profile and worker reachability.

## Native client check

With Docker and Codex CLI available, run the following separately from the
integration suite. Both use the same default ports.

```sh
node --import tsx scripts/check-native-handoff.mjs
```

This opens an ephemeral Codex app-server thread with a temporary home,
without a model turn. A native MCP caller claims a task. A separate modern
client opens a question. After restarting just the test Hub, the same
native caller retries the original claim, reads the opening and sends a
reply twice with the same command ID. On Codex CLI 0.180.0 the server
recovered on the next call and the journal held one claim and two messages.
The check writes `native-handoff.json` in the test evidence directory.

The native test measures transport recovery. The watcher test captures
queue arguments and Claude monitor output. Neither measures a model's
decision quality or proves delivery to a live model context. Keep the
[installed-client wiki check](../reference/decision-wiki.md#direct-use)
as a separate rollout requirement. A stale or unreviewed installation
cannot qualify the candidate.
