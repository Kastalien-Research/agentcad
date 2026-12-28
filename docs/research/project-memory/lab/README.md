# Reproducing the study

[Overview](../README.md) · [Results and interpretation](../evidence/README.md) · [Acceptance plan](../evaluation.md)

The lab contains standalone fixtures. Nothing here installs a plugin or starts a persistent service. All tool arguments, records and actions in the archived examples are fictional. The historical alternatives in the adjacent directory are research submissions. Do not apply their schemas to a live project.

## One offline command

Use a full Git clone with the pinned main commit `8f95a1f833f8a7ce334d6c5ab8d36ec30dc46920` and its source files available. Run from the repository root. The tested environment was macOS, Python 3.13.2 with SQLite 3.45.3 and FTS5, and Node 26.5.1 with its bundled SQLite 3.53.4. No third-party package installation is required for these checks. Use Node 26 with `node:sqlite` and TypeScript stripping. Some fixtures also use module hooks. Use Python 3.11 or newer with SQLite 3.43+ and FTS5. Leave Python assertions enabled.

```sh
python3 -B docs/research/project-memory/lab/verify.py
```

[verify.py](verify.py) checks archived digests, replays the synthetic actions, verifies the saved cosine scores, exercises SQL and both contract models, reruns the alternative experiments, and checks consistency of saved client and provider summaries. It never invokes Claude Code, Codex, an MCP service or an external API. Some fixtures create temporary databases and intentionally terminate **their own child process** to test transaction recovery. Local timing values, reported model usage and the occurrence of a live client event cannot be independently regenerated from the saved files. The verifier checks the deterministic results and the internal consistency of recorded summaries. Review the source before running it.

One reducer probe obtains the three pinned TypeScript files from Git. The independent reviewer’s probe imports the current worktree's reducer. This was also verified on the merged rename at `cea8094`. Run on the study branch for a like-for-like comparison. A shallow clone or a later incompatible reducer can fail that comparison. The Beacon SQL appendix checks selected invariants under CLI-style commits. Timing, memory use, row order without a tie breaker, floating point values and query planner behavior can vary with engine builds.

| File | What it checks | Scope |
|---|---|---|
| [contract.sql](contract.sql) | Fresh vault DDL, FTS5, receipt and control layout | An example of physical storage. No migration of product data. |
| [admission.py](admission.py) | Prefix rollback, re-import under a different writer, prior suppression, restored database, writer and incarnation fences | A memory object stands in for a separate authority. No distributed durability claim. |
| [continuity.py](continuity.py) | Replay two real pilot selections, collapse a common source, support, refute, expire and revalidate, remove a root, check range and retry behavior | A small deterministic validator. Synthetic body digests and origins are test data. |
| [snapshot.py](snapshot.py) | Private challenge and term isolation, public challenge, derivative removal, bounded SQL rejection and stale authorization | In-process examples only. Never accept untrusted SQL using this harness. |
| [hub-contract.mjs](hub-contract.mjs) | Reducer behavior for family and exact-version subscriptions, expiry, acknowledgment, path overlap and late completion | Runs pinned reducer logic offline. The [producer exchange and recovery checks](../evaluation.md#two-agents-on-disjoint-scopes) require real clients and remain future tests. |
| [editions.py](editions.py) | Orderings of track updates, stale proof, migration, verification, retries and withdrawals | Atomic single-authority model. |
| [slots.py](slots.py) | Protected and contrary candidates, empty matches, identical ranks and bounded displacement | Earlier one-slot control only. |
| [replay.py](replay.py) | Fixed request hashes, visible interfaces, all recorded synthetic calls, responses and first dispatch against a separate fixed answer key | No fresh model call. |
| [mixing.py](mixing.py) | Recompute all ranks from [saved similarities](similarity.json) | Default is offline. A live rerun is separately gated. |
| [provider.py](provider.py) | Parses two local synthetic streams and failure responses by default | The opt-in mode spends API quota. |
| [quality/](quality/README.md) | Verify the prior commitment, reconstruct the prompts and SQL, re-execute scoring and family tests for the model study | Offline replay. Generating new observations is a separate paid action. |
| [compact.py](compact.py) | Native compaction under a deliberately lossy mock summary | Local client exercise, excluded from offline execution. |
| [wire.py](wire.py) | Real CLI requests against a loopback-only stub, normal and incomplete stream | Excluded from the offline command. |

Individual JSON files share their script's basename. Outside the separate [model studies](quality/README.md), the client and API summaries are [scored.json](scored.json), [wire.json](wire.json), [wire-faults.json](wire-faults.json) and [provider.json](provider.json). The full alternative checks, including [Atlas](../evidence/atlas/probe.mjs), [Beacon](../evidence/beacon/spec.md), [Cascade](../evidence/cascade/probe.py), [Beacon review](../evidence/beacon-review/review.md) and [gateway review](../evidence/gateway-review/probe.py), are adjacent.

## Checking the module example

The [worked table](../grounding.md#the-kubernetes-example) specifies eight fictional modules. Compute the mean over all eight, including the four with zero topic hits. With the published inputs, compare score order at `b = 0`, `0.5` and `0.75`. Repeating a citation, opening a file twice or adding a hidden document must leave the visible result unchanged. The two 300-line modules must tie on the Kubernetes score and differ in topic share.

The offline bundle predates the [new behavior tests](../evaluation.md#a-successor-with-no-handoff). The old controls still exercise recovery and selection mechanics. Passing them cannot certify project-wide intake, action declarations, the proposed module ranking or immediate belief revision.

## Checking the two-agent example

This additional manual check uses the [reducer](../../../../src/celld/domain/reducer.ts) and [snapshot queries](../../../../src/celld/domain/queries.ts) at `cea8094`. It is separate from `verify.py`. Use in-memory state and synthetic commands as in [hub-contract.mjs](hub-contract.mjs). Check that applying each command’s events to the prior state reproduces its returned state.

1. For each case create a fresh workspace as A, join as B, create and claim B’s invoice problem, then declare B’s `invoices` read scope. Issue the six commands one second apart starting at second 1, with the report as command 6.
2. Have A report `pricing`, family `currency` and assumption `amountUnits`. Give B the same family only, assumption only, both, family expiring at second 6, or neither. Other leases expire at second 50. Check A’s `list_impacts` results. Expect **1, 1, 1, 0, 0** impacts respectively, with two reasons in the third case. B’s channel is still empty.
3. Using the known problem ID, post A’s opening, read it as B, post B’s reply citing the first message ID, then read the reply as A. Check the IDs and authors. Both posts emit `message_posted`. In the matched cases verify the impact remains pending until B explicitly acknowledges it. In the other cases there is no impact to acknowledge.

This exercises the two logical actors in process. It bypasses clients, network transport, authentication and durable storage. The [direct-use plan](../evaluation.md#two-agents-on-disjoint-scopes) tests those boundaries separately. See the separate [reminder and behavior tests](../evaluation.md#score-capability-and-behavior-separately) and [wiki reread cases](../evaluation.md#decision-wiki-is-a-release-veto).

## Optional local CLI fixture

From this lab directory with the installed executables on PATH, the following commands use fresh temporary homes, fictional credentials and a loopback server. They do not call a real inference endpoint. They require permission to bind a local port. The client versions used for the saved observations were Codex CLI 0.180.0 and Claude Code 2.1.358. The stub speaks a deliberately narrow subset, emits one known harmless tool request and records no request bodies, authentication headers or real system instructions. It is unsuitable as a proxy.

```sh
python3 -B wire.py --local-stubs
python3 -B wire.py --local-faults
python3 -B compact.py --local-compaction
```

The second command stops the first stream immediately after an action block. Compare its last frame, the actual tool receipt count, the next submitted result and the final marker. The third command tests native compaction with local scripts and checks for a summary in the subsequent request. Compare [the saved observations](compact.json) to the [boundary analysis](../gateway.md#what-crossed-a-real-compaction-boundary). A change in client behavior is an observation worth reporting. Do not force a new client to match the old result.

## Optional metered experiments

**These are excluded from offline verification.** Only run them with authorized provider access, a private working directory for outputs and an explicit budget. No credential belongs in an output or source file. The live paths use the caller's authenticated client or provider environment. Inspect the current client configuration, model availability, policies and rates first.

- `run.py --live-client CLIENT ARM NEW_OUTPUT_DIRECTORY` via Python launches one live synthetic continuation, with `CLIENT` equal to `codex` or `claude` and `ARM` in `A B C D`. Use an empty, owner-only path outside the repository. The launcher enables the three inert desk operations for this invocation. It does not edit installed settings. Logs can contain sensitive client metadata. Keep them private. `score.py STUDY_PARENT_DIRECTORY` grades the immediate run subdirectories. Do not publish raw responses, errors, credentials or unrelated context. Scoring after a fresh run may differ.
- `provider.py --live-synthetic` via Python uses `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` from the process environment. It sends at most two fixed requests per provider with a maximum of 128 generated tokens per request. No automatic retries, redirect support or arbitrary destination. It checks a fictional document lookup and returns selected counters. A failed or partial exchange is a result to inspect before repeating any metered call.
- `mixing.py --live-embeddings` via Python uses `VOYAGE_API_KEY` to send the fixed query and document batches. It prints the similarity table as JSON and reports aggregate scores separately. Preserve the original observations. Compare a new response from an isolated copy if the model revision changes. The default command uses the archived table.

- [The three model experiments](quality/README.md) have separate, much larger maximum call counts. Its replay is included in the offline verifier.

All live trials here are limited to a research question. No tool path offers permission to collect production project content.
