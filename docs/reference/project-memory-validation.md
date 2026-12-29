# Project memory checks and release limits

This is a single-device research candidate for the
[project memory specification](../research/project-memory/README.md).
The [walkthrough](project-memory.md) runs with synthetic data and no
provider. Keep deployment, cutover and automatic steering disabled.

## Repeat the checks

Run the following under Node 22.21.1 and Python 3.13 after a frozen install.
The HTTP and event-type checks require permission for local listeners.

```sh
pnpm test:wiki
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
pnpm test:memory
```

Then use Node 24 for the standalone CLI and the actual offline npm tarball.

```sh
node --test --test-concurrency=3 packages/decision-wiki/test/*.test.ts scripts/test-package-wiki.mjs
```

The development runs passed 739 Vitest checks, nine existing plugin checks,
35 broker tests, seven review and Hub checks, both successor demos, and
93 standalone and packaged checks. The additional mixed-writer exercise
ran three races for each of the three pairings. One replacement survived
per predecessor in all nine. Node 22 reports an experimental SQLite warning.
The tests also run from [.github/workflows/ci.yml](../../.github/workflows/ci.yml).

## What is exercised

| Specification | Runnable observation | Boundary |
| --- | --- | --- |
| [Overview](../research/project-memory/README.md) | [Two-way demo](../../scripts/demo-memory.mjs) records two failed child checks and a passing check in an unassigned session. A different principal in a linked worktree uses fresh processes, native MCP and Code Mode. Private data with the same search term stays hidden. | The fixture generates the events and simulates hook inputs. Retrieval accuracy and time against a fresh human investigation remain unmeasured. |
| [Storage](../research/project-memory/storage.md) | [Failure tests](../../src/memory/test_failure.py) cover 1,000 seeded before/after SQL interruptions and retries on one stream, four abrupt process exits, a two-writer race, denied positions, quota and fenced journal delivery. [Recovery tests](../../src/memory/test_views.py) cover later admissions, withdrawal across restore and expiration. | Local SQLite rollback transactions, attached audience files and independent authority tables. No durable offline spool, remote replication, disk-full certification, device revocation, backup disaster recovery or verified media erasure. Quota counts payloads and a metadata estimate. |
| [Protocol](../research/project-memory/protocol.md) | [Service tests](../../src/memory/test_service.py) cover graphemes across 64 KiB, arbitrary binary slices, empty spans, cursor binding, revocation, query rejection and a longer retention grant. [Code Mode tests](../../src/memory/__tests__/port.test.ts) cover disabled discovery, reconnect and invocation separation. | Synchronous stdio. Recursive reduction verifies a bounded claim graph, without model delegation. Narrow oversized searches and SQL windows. Credential custody and a cooperative Unix account are assumed. |
| [Grounding](../research/project-memory/grounding.md) | Target-specific links, unmapped targets, corrections, missing and explicit declarations, failed actions, exact reverse lookup and the published Kubernetes example scores run under the broker tests. | A cooperating host can require inline declarations. Native observers can only flag missing ones. Topic sizes and version annotations are supplied by an authorized maintainer. No inferred mappings across renames or automatic promotion. |
| [Contracts](../research/project-memory/contracts.md) | The registry tests exercise serial conflicts, old pins, invalid transitive mixes, restart, verified output changes, verifier detachment, withdrawal, advance notice and independent source drift detection. [Hub exercise](../../scripts/test-memory-hub.mjs) runs the existing celld reducer and query implementation, loses a post response and verifies readback and a still-pending impact. | One local registry, plaintext editions and a JSON-field verifier. A file watcher can observe current bytes only. Successful local verification depends on the independent host's observed digest and verifier's governance and impact attestation. No cross-service atomic commit. |
| [Feedback](../research/project-memory/feedback.md) | Exact scalar witnesses, duplicate source families, intermediate challenges, stale descendants, disabled steering in wiki projects, explicit lookup, raw and conditioned outputs, pending packet invalidation and bounded evidence reduction run in [test_views.py](../../src/memory/test_views.py). | Exact matching on trusted supplied scope. Unknown compatibility stays historical. No production catalog permission service, calibrated model effects, automatic entity merging, independent empirical validation of origins or efficacy claim. |
| [Gateway](../research/project-memory/gateway.md) | Independent host packet and phase operations keep an unknown model-use status. | No gateway, provider traffic, model inclusion claim, autonomous processor or transcript import. |
| [Wiki integration](../research/project-memory/wiki-integration.md) | [Review tests](../../scripts/test-review.mjs) exercise both callback paths, overlaps, globals, second supersession during delivery, sibling holds, reset, unavailable authority and writer races. [Tarball check](../../scripts/test-package-wiki.mjs) reads a new decision with the pinned CLI. | Standalone and bundled writers cooperate on a single local state path. The pinned writer lacks that protection. No install, release switch, duplicate-handler migration or change to live user projects. |
| [Evaluation](../research/project-memory/evaluation.md) | The tests independently inspect stored records, outputs, receipts, scopes, actual bytes, channel messages and denied operations. The fixture distinguishes a proposal, unknown outcome, callback, trusted execution and Hub posting. | These are correctness checks. Seeded interruptions share one stream, and only four kills are real process exits. Neither constitutes a locked efficacy study or production qualification. |

[Worker checks](../../src/memory/test_failure.py) use disposable children
that emit rows before a real wall timeout or a simulated CPU timer signal.
They verify a single attempt, `BUSY` without partial rows, a separate
`QUERY_REJECTED` denial and successful search, exact reads and subsequent SQL.

[Binary publication checks](../../src/memory/test_publication.py) round-trip
exact, partial and redacted payloads across the 64 KiB boundary through manual
and standing publication. They verify retry identity, withdrawal, opaque
binary screening, owner and session isolation, and destination body policy.

### Native sessions and communication

During development the coordinator separately exercised installed Codex
and Claude Code in temporary signed-out profiles with a scripted loopback
provider. Those controlled checks inspected held edits, replacement during
delivery, outstanding requests before explicit acknowledgment, observed
metadata, credential-scoped search, exact reads and withdrawal. They are
separate from CI. They do not show an unaided agent initiating contact,
correct model reasoning, or automatic delivery to idle production clients.

Local directed review and the foreground watcher work while optional history
is off. Run a cooperating watcher on each side. The clock is illustrative.
Outside this pilot, the existing plugin's impact wake remains separate.
The relay exercises public Hub operations and mirrors locally authored
messages. It does not import arbitrary outside conversations or forge an
impact acknowledgment. A missing recipient route, disabled watcher or
stopped launcher requires operational recovery. A role revocation cannot
erase a message or already-released bytes from an agent's context.

### Safety controls to preserve

The SQL worker receives only a bounded in-memory projection and no credentials.
It uses a SELECT allowlist, SQLite authorizer, read-only mode, hard SQLite
heap limit, CPU timer, operation budget and wall deadline. It checks that new
file and socket descriptors are unavailable before executing. Linux adds an
address-space cap. macOS uses the SQLite heap limit without a process-wide
address-space guarantee. This is not a reviewed hostile-code sandbox. Keep
SQL disabled for untrusted clients. The text guard intentionally rejects some
legitimate structured or opaque inputs and cannot identify every sensitive
string. Only preclassified data belongs in approved payloads.

To stop a trial, disable capture, publication, ingestion and steering with
`configure`, revoke outstanding grants and retire sessions. Resolve pending
operational reviews separately. Preserve wiki decisions and follow the
[rollback notes](../../packages/decision-wiki/UPSTREAM.md). Do not replace
a live ledger or the authority with an older backup.
