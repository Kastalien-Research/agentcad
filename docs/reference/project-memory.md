# Project memory pilot

This candidate lets a successor inspect an unassigned worker’s approved observations after the worker and broker exit. A separate coordination registry lets affected owners exchange requests even when collection is off. Both require explicit enrollment by a trusted local owner. Normal Unicomplex setup neither creates a memory directory nor starts the broker.

Use a **disposable project** and **synthetic observations**. This is a local evaluation of the [research specification](../research/project-memory/README.md). One operating-system account owns every process. This arrangement assumes trusted launchers and cooperating workers. A hostile process with that account’s file access could read the grants or alter the database. Keep real project data, normal client profiles and existing installations out of the pilot.

## Reproduce the checks

Run from the isolated Unicomplex checkout. Use Node 22.21.1, pnpm 11.18.0, Python 3.11 or newer with SQLite limits, Git, npm and tar. Node 24 runs the upstream standalone tests. SQLite must support FTS5 secure deletion. No model, provider account, Hub daemon or container is required.

```sh
pnpm install --frozen-lockfile
pnpm test:wiki
pnpm test:memory
pnpm check:types
pnpm check:lint
pnpm check:cycles
pnpm check:event-types
pnpm build
pnpm exec vitest run --maxWorkers=3
# In a Node 24 shell
node --test --test-concurrency=2 packages/decision-wiki/test/*.test.ts
```

`test:memory` builds the wiki bundle and the stdio Code Mode server. It creates isolated working directories, loopback-free Unix sockets, synthetic observations and local grants. The broker needs permission to listen on its socket. CI runs these tests and the standalone package tests.

| Reproducible case | What to inspect |
| --- | --- |
| [Two native callback shapes](../../scripts/test-memory-recovery.mjs) | Producer processes exit. A fresh stdio MCP client in another Git worktree reopens three exact excerpts and checks sessions, turns and SQL after broker restart. A private line is absent from storage and the successor’s context. These are callback fixtures. |
| [Live local adapters](../../scripts/test-memory-adapters.mjs) | Real SDK client processes, a later Code Mode lookup using `tb.vars`, resources that change after doubt, denial after revocation, a cross-client exchange with history off, and a separate watcher with transport receipts. |
| [Admission](../../scripts/test-memory.mjs) and [controls](../../scripts/test-memory-controls.mjs) | Exact ranges across 64 KiB, privacy, replay, holes, children, grants, manual release, SQL, index repair, journal cursors and fenced recovery. |
| [Dependencies and channels](../../scripts/test-memory-registry.mjs) | Proposal and publication timing, assignment transfer, independent polling, missing files, reviews, mixed pins, witnessed reads, stale output checks, a lost response after a Hub post, and target-side impact lookup against the real celld reducer in process. |
| [Wiki reread](../../scripts/test-project-reread.mjs) and [writers](../../scripts/test-wiki-writers.mjs) | Held siblings, two messages during a hold, compaction, loss of the binding, concurrent standalone and bundled writes, a packed standalone artifact, preservation of the ledger across rollback and missing records. |
| [Experimental comparisons](../../scripts/test-memory-experiments.mjs) and [delivery schedules](../../scripts/test-memory-schedules.mjs) | The four Kubernetes scores, repeated origins, a bounded investigation, a keyed lookup, a one-slot control, 1,000 deterministic retry/withdrawal cases and a separate exposure witness. These schedules do not exhaust process-kill interleavings. |

## Two worktrees without a handoff

The following shell walkthrough uses a broker owned by a temporary directory. Never point it at an installed client. It leaves the temporary directory available for inspection. Keep socket paths below 100 bytes.

```sh
ROOT="$PWD"
TEMP=$(mktemp -d /tmp/uc06.XXXXXXXX)
TEMP=$(cd "$TEMP" && pwd -P)
WRITER="$TEMP/writer"
READER="$TEMP/reader"
H="$TEMP/service"
export UNICOMPLEX_STATE_DIR="$TEMP/state"
git init -q "$WRITER"
git -C "$WRITER" -c user.name=Fixture -c user.email=fixture@example.invalid \
  -c core.hooksPath=/dev/null -c commit.gpgsign=false commit --allow-empty -qm base
git -C "$WRITER" worktree add --detach "$READER"
mkdir -p "$WRITER/.claude"
printf '%s\n' '{"version":1,"modules":{"billing":{"globs":["src/**"],"gate":false}}}' \
  > "$WRITER/.claude/decision-wiki.json"
node scripts/memory-project-demo.mjs "$H" "$WRITER" "$READER"
node memory/main.mjs serve "$H" &
BROKER=$!
```

After `ready`, the following calls simulate a **cooperating host**. This credential is deliberately authorized for synthetic complete messages. In a real integration the trusted source must classify each permitted field before sending it. The separate callback demo below accepts only preapproved output lines.

```sh
printf '%s\n' '{"host":"codex","session":"worker","native":"p","kind":"proposal","action":"check","targets":["src/check.js"],"grounding":{"status":"cited","sources":[{"resource":"fixture/currency","revision":"c2","property":"price units"}]}}' |
  node memory/main.mjs call "$H/producer" capture proposal-1
printf '%s\n' '{"host":"codex","session":"worker","native":"a","kind":"returned","action":"check","text":"invoice check failed after conversion"}' |
  node memory/main.mjs call "$H/producer" capture result-1
printf '%s\n' '{"host":"codex","session":"worker","native":"b","kind":"returned","text":"invoice check failed on negative input"}' |
  node memory/main.mjs call "$H/producer" capture result-2
printf '%s\n' '{"host":"codex","session":"worker","native":"c","kind":"returned","text":"invoice check passed with signed conversion"}' |
  node memory/main.mjs call "$H/producer" capture result-3
printf '%s\n' '{"host":"codex","session":"worker","native":"d","private":true,"kind":"approved_message","text":"private control"}' |
  node memory/main.mjs call "$H/producer" capture control
kill "$BROKER"
wait "$BROKER"
node memory/main.mjs serve "$H" &
BROKER=$!
```

After the new process says `ready`, use the reader credential alone. The producer received both its private `ref` and a separate `publication` for eligible events. The reader finds project addresses without knowing the worker’s name or receiving either identifier.

```sh
printf '%s\n' '{}' | node memory/main.mjs call "$H/reader" sessions
printf '%s\n' '{"terms":["invoice"]}' | node memory/main.mjs call "$H/reader" search
printf '%s\n' '{"terms":["private"]}' | node memory/main.mjs call "$H/reader" search
printf '%s\n' '{"resource":"fixture/currency"}' | node memory/main.mjs call "$H/reader" sources
printf '%s\n' '{"sql":"SELECT ref, text FROM events WHERE kind=? ORDER BY ordinal","bindings":["returned"]}' |
  node memory/main.mjs call "$H/reader" query
REF=$(printf '%s\n' '{"terms":["signed"]}' | node memory/main.mjs call "$H/reader" search |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0)).items[0].ref')
printf '{"ref":"%s","encoding":"text"}\n' "$REF" | node memory/main.mjs call "$H/reader" read
printf '%s\n' '{"native":"c"}' | node memory/main.mjs call "$H/producer" withdraw revoke-c
# This last read must fail with UNAVAILABLE.
printf '{"ref":"%s","encoding":"text"}\n' "$REF" | node memory/main.mjs call "$H/reader" read
kill "$BROKER"
wait "$BROKER"
```

## Connect a client

Use one of these stdio server commands in a temporary profile with the broker running, the client working directory set to `READER` and the same isolated `UNICOMPLEX_STATE_DIR`. Substitute absolute paths in the actual argument vector. Pass the path to a grant file, never its contents.

```sh
(cd "$READER" && node "$ROOT/memory/mcp.mjs" "$H/reader")
(cd "$READER" && node "$ROOT/memory/code-mode.mjs" "$H/reader")
```

The first offers `memory_search` with `{"params":{"terms":["invoice"]}}` and `memory_read` with `{"params":{"ref":"…","encoding":"text"}}`. Mutations also take a top-level `requestId`. Authorized state views are dynamic MCP resources. The second offers `catalog.operations.memory` in discovery and `tb.memory` in execute. Save a small handle across requests in the same runtime.

```js
async () => {
  const result = await tb.memory.search({terms:["invoice"],limit:4})
  if (!result.items.length) return result.coverage
  const {ref, range} = result.items[0]
  await tb.vars.set("invoice", {ref,range})
  return {ref,range}
}
```

```js
async () => {
  const {ref,range:[lo,hi]} = await tb.vars.get("invoice")
  return tb.memory.read({ref,lo,hi,encoding:"base64"})
}
```

A reconnect loses variables. Repeat the search or use a previously saved, permitted citation. A Code Mode exact page is at most 8,192 bytes and rejects oversized serialized results. Ordinary broker reads allow 65,536 bytes. One mutating memory operation is permitted per execute invocation, separate from a Hub mutation. No default HTTP runtime receives credentials.

## Native callback pilot

In a new directory outside the project, prepare a capture-only binding for one worker. Choose `claude` or `codex` as the host. The JSON array must contain the approved complete output lines before launch. An empty list permits metadata alone.

```sh
O="$TEMP/observer-test"
printf '%s\n' '["approved line one","approved line two"]' |
  node scripts/memory-observer-demo.mjs "$O" "$WRITER" "$READER" codex
node memory/main.mjs serve "$O"
```

In an isolated host profile, add `node /absolute/path/to/memory/observe.mjs /absolute/path/to/observer-test/observer` as an **additional** callback for supported `SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `PostCompact` and `SessionEnd` events. Leave the wiki callbacks in place. The first observed session-open binds a one-use capture credential. A child needs its own separately issued grant. The observer never opens a transcript, sends prompts or retains shell inputs. Only exact approved lines in Bash or exec_command output may enter a returned excerpt. Use `$O/reader` for the successor. A tool return is a host observation. Only a separately trusted executor may record a measurement or verified result.

The opt-in observer reports unavailable capture on stderr and leaves the wiki hook alone. There is no offline spool. An absent callback can be undetectable and a lost observation cannot be reconstructed. Coverage remains partial or unknown. Inspect the [callback fixture](../../scripts/test-memory-recovery.mjs) for a reproducible process-level example without client installation.

## An unanswered request and a wiki reread

Start with an already enrolled **disposable** wiki handled only by this bundle. The [paired callback test](../../scripts/test-project-reread.mjs) builds one from scratch. In a fresh synthetic project use a different broker home for this example. Only coordination is enabled. The host, broker, hooks and demo scripts must use the same isolated `UNICOMPLEX_STATE_DIR`.

```sh
W="$TEMP/coordination"
node scripts/memory-wiki-demo.mjs init "$W" "$WRITER"
node memory/main.mjs serve "$W"
```

In the recipient’s isolated profile set `UNICOMPLEX_INBOX` to the absolute path `$W/inbox` before session start. The launcher provisions this file using the actual host session ID. SessionStart may precede provisioning. A mapped edit without a working binding stays held. Use a fresh home and the appropriate host for each run.

```sh
# Another terminal in the Unicomplex checkout, using the same paths as above
node scripts/memory-wiki-demo.mjs bind "$W" "$WRITER" codex "$SESSION" billing
node memory/main.mjs watch "$W/consumer"
```

After first complete delivery, send a scoped question in a separate terminal. Use the returned request and exchange IDs in subsequent commands.

```sh
node scripts/memory-wiki-demo.mjs send "$W" 0
node scripts/memory-wiki-demo.mjs inspect "$W" "$EXCHANGE"
# After observing the hold and actual context, have the recipient acknowledge.
node scripts/memory-wiki-demo.mjs ack "$W" "$REQUEST"
```

A second change takes expected head `1`. A new unanswered request includes the work’s mapped modules. The plugin queries the inbox during the locked preflight, presents untrusted channel text separately, and holds affected calls through full delivery of every current global and matching decision. Only witnessed final frames advance the through-position. The recipient can acknowledge before editing. Reading alone leaves the request open. The host must preserve the launcher binding through compaction, retries and child contexts.

Use the native `memory/mcp.mjs` or Code Mode `memory/code-mode.mjs` entry from the client worktree with `$W/producer` or `$W/consumer` to exercise `inbox`, `channel`, `send`, `acknowledge`, `review` and `checkReferences`. A publisher can `previewImpact`, `propose` and `reportChange`. The demo’s owner-side bind command creates the assignment and an opened reference. The CLI watcher confirms transport after a successful stream write. No automatic delivery to an idle model is assumed. Timeouts remain visible to the participants and the next wiki check.

## Authority and operations

Use `node memory/main.mjs` with the following arguments. Administrative commands run outside the agent catalog. The [policy and grant schemas](../../memory/authority.mjs) and the three `scripts/memory-*-demo.mjs` files are executable examples. Owner commands and `call` take JSON on stdin where applicable. Use `{}` for an empty request.

| Arguments | Effect |
| --- | --- |
| `enroll HOME WORKTREE` | Create an owner-only directory outside the project, pin the current Git common root and enrollment identity, and approve features. An empty policy enables nothing. Capture requires retention in milliseconds and a byte quota. Coordination requires a reminder interval and window. |
| `issue HOME FILE` | Write an exclusive 0600 credential outside the project and print the lease ID. Specify actor, native host, session and child, producer and epoch, worktree, purpose, destination, permissions and absolute expiration in epoch milliseconds. Project audiences share only a specific approved group. |
| `revoke HOME LEASE` | Retire a single credential. Socket requests and watch deliveries recheck authority. An edit using a retired inbox remains held. |
| `features HOME` | Supply `{"expected":1,"features":["history"]}` to replace the active feature subset. Returns the new generation. Only previously approved features are eligible. The history switch controls reads. The bodies switch controls new intake. Coordination, sharing, graph, evidence ranking, tool ranking and packets have distinct switches. |
| `serve HOME` | Serve one versioned JSON request per connection on a local owner-only socket. Watch requests retain the connection. No TCP listener. |
| `call FILE OP [KEY]` | Send a broker operation. Reuse the same key and logical payload after an ambiguous mutation. A different payload using the same key conflicts. |
| `watch FILE` | Print current and later pings for that actor and assignment. Reconnect after a process restart. A personal acknowledgment stops further reminders for its request. |
| `recover HOME` | Offline owner procedure. Stop the broker, retain the independent authority and verify the checkpoint. Supply `{"expected":1,"confirm":"retire-grants"}` with the actual current generation. This rotates addresses and retires **all grants**. Reissue approved bindings before resuming. Never restore an old authority over newer control records. |

**Storage.** Each physical private or group vault has its own streams, admitted events, FTS5 statistics, evidence chunks, graph edges, vetoes and local gaps. The broker uses SQLite rollback journals to commit intake, a standing release and external freshness markers together. Replays use a native source namespace and a separate request key. Reuse the same source epoch on retry. Explicit source positions refuse jumps. A `gap` event records a known missing interval. Sessions without a witnessed close remain open. A closed stream is only as complete as its observer.

A standing policy chooses `bodyKinds`, `allowedMedia` and `sharedKinds` separately. A `private` observation skips the standing release. For explicitly approved `manualKinds`, a `share` credential for the same stream and scope can call `releaseEvidence` on a simple host observation. `withdraw` can fence a native key before first intake or remove a retained reference, its published copy and reverse derivations. A repair-only credential can `rebuild` indexes after validating evidence and foreign keys. The offline recovery operation supports up to eight matching archives in one transaction. Older data than the independent checkpoint stays quarantined. Prior human or model exposure cannot be undone.

**Queries.** Literal `search`, `sessions`, `turns`, `coverage`, `select`, `neighbors`, `read`, `describe`, `query` and `sources` share the same role checks. Continuations last at most 60 seconds, expire on relevant control changes and do not survive a restart. An exact address survives ordinary restart. Text spans use half-open UTF-8 byte offsets and require intact graphemes. Base64 handles binary and arbitrary boundaries. Exact bodies are limited to 8 MiB each. Quota, withheld and oversize outcomes remain explicit.

SQL operates on a fresh ordinary SQLite database in a disposable, restricted [Python worker](../../memory/reader.py). No project filename, service connection or credentials enter the worker. The broker projects at most 2,000 events and 4 MiB, with 512-byte text excerpts. Bind values using `?`. A single SELECT can use joins, filters, ordering, grouping and `count`, `min`, `max`, `length` or `coalesce`. Output is bounded to 50 rows and 16 KiB. Excess work rejects the statement. Linux adds address-space limits. A complete OS sandbox for hostile clients has not been qualified. Leave SQL disabled where those guarantees are required.

Each query starts one worker. The broker waits at most 500 ms, including interpreter startup. The worker sets a 100 ms CPU timer and limits SQLite to 500,000 instructions. A successful result has `stopReason` set to `complete`. The broker discards all rows on failure and never retries a query. Narrow the selection before making any new request. Session listings and exact reads remain available under their own permissions.

| Broker error | Query stop reason | Meaning |
| --- | --- | --- |
| `BUSY` | `QUERY_TIMEOUT` or `QUERY_CPU_TIMEOUT` | Wall time or CPU time expired. |
| `QUERY_REJECTED` | `QUERY_REJECTED` | The statement was malformed or disallowed. |
| `LIMIT` | `QUERY_INSTRUCTION_LIMIT` or `QUERY_OUTPUT_LIMIT` | The execution or output budget was exhausted. |
| `UNAVAILABLE` | `QUERY_WORKER_FAILED` | The worker failed to start, exited unexpectedly or returned an invalid response. |

The [worker tests](../../scripts/test-memory-query.mjs) check that a process emitting apparent rows before failing cannot produce a successful response. The [successor tests](../../scripts/test-memory-recovery.mjs) verify the MCP response and record the elapsed query time without logging statements or results.

**Grounding.** A cooperating host can attach `grounding` and target paths to a proposal, or an authorized agent can call `ground` using the returned logical action ID. `none`, `unknown`, `cited` and an absent declaration have different meanings. Corrections name the current declaration in `supersedes`. Module IDs include their mapping revision. The real wiki glob resolver handles overlaps and ignored main-checkout fallback. An unallocatable multi-target citation remains at the action. Inspect `action_sources` and `module_links` by bound module or resource. Curated links, observed openings and declared citations stay separate. An opened reference can independently warrant a possible-match ping through `depend`. Neither a citation nor a topic score grants a contract.

## Coordination and versions

The [registry](../../memory/registry.mjs) and [channel operations](../../memory/channels.mjs) have separate storage and retention from optional history. Each cohort has a checked incarnation and an external stamp. Stale or missing storage cannot silently yield an empty inbox. Assignment changes use a generation fence. Register opened, assumed, declared or retained dependencies, or link work indirectly. A publisher can add affected work explicitly. Same-owner changes produce a local review.

1. The owner uses `assign`. A consumer uses `depend` and optionally `linkWork`. A publisher can use `previewImpact` before `stageEdition`, `propose` or `publish`. A publication uses an expected family head. The publisher can open a discussion before or at publication. Without an opening the workspace posts a separate notice, attributed to the workspace. The publication can commit while the recipient is silent.
2. `channel` includes actual messages, reminder attempts, signed outreach delay relative to publication, recorded reviews and any matched Hub IDs. Reply with `send` and `replyTo`. A new question uses `request:true`. `acknowledge` records receipt only. `review` separately records a disposition with a reason. Disputes remain unresolved until replaced explicitly. An older serial needs the current `expectedHead` before review. Checked positions and contiguous reviewed positions can differ.
3. A publisher may `track` an owner-allowed relative file and `scan` it. Optional `pollMs` samples approved `trackedPaths` while the broker runs, independently of the message stream. A disappearance or changed digest creates a review. Equal samples cannot establish uninterrupted continuity. `checkReferences` fetches intervening registry events. A fresh grant must re-register a tracker after lease retirement.
4. `resolve` and `seal` check a transitive closure of exact editions. `adopt` compares the previous attempt generation and parent. `resume` returns the old manifest and current availability separately. Withdrawal, assignment changes and detected file drift stop dependent use. The harness credentials for `attestConsumption`, `verifyOutput` and `commitAcceptance` should be separate. The verifier supplies evidence of actual observed loads, checks, target, output digest, coverage and independent authority checks. The broker validates these receipts and their freshness. It trusts the named witnesses. It does not run arbitrary project tests or publish an artifact itself.

### Optional local Hub bridge

Only a separate relay credential can publish to a preselected loopback Hub. Its actor must be the enrolled Hub ID. Specify `workspace`, `hubURL`, `hubId`, `hubTeam` and an explicit workspace-relay grant for fallback notices. Use real task IDs and actor assignments in `assign`. The bridge uses [the existing public client](../../plugins/unicomplex-impact/hub.mjs). No normal enrollment runs this step.

- `node memory/bridge.mjs FILE` drains one authorized batch. It reports material changes, verifies current ownership and rereads both directions in the affected channel. Repeating an uncertain post checks the original Hub message ID and exact body. A failed confirmation remains pending. Each participant relays its own messages. No automatic Hub impact acknowledgment occurs.
- `node memory/bridge.mjs FILE IMPACT_ID` requires the recipient’s import permission as well. It checks the targeted impact and reads its originating event before associating it with the existing exchange. Both adapters assume this broker is the authoring path for coordinated requests. Arbitrary Hub posts are not interpreted as authenticated inbox requests.
- `node memory/journal.mjs FILE AFTER FENCE [HEAD]` imports one metadata-only page through `readWorkspaceEvents` using a separate authority, issuer, start cut, workspace and source epoch. Authorize the `hub_event` class. The initial fence is zero. Reuse the returned position and fence for the next call. Gaps, rewinds and competing importers fail closed. Historical backfill needs separate consent. Impact-watcher progress remains independent.

## Working beliefs and experiments

All optional routing is explicit and local. `report` takes a statement, structured `claim`, falsifier, evidence references and optionally up to three guiding terms. `challenge` creates an independent observation. Reports never become measurements by repetition. The [graph](../../memory/graph.mjs) replays admitted dependencies, checks current assignment, edition and scope and folds measurements from the same witness family. For this fixture two independent exact executor roots agreeing on a predicate can support a verified claim. A contrary measurement or scoped doubt suspends influence through dependent reports. Expiry or removal of the contrary evidence cannot reactivate the old claim.

- A task needs a current manifest binding or owner-declared `noPins:true`, plus a tree, environment and tool version. The fixture supplies those values. `state` distinguishes claims, entities, constraints, unresolved work and changes. A packet drops whole claims under a conservative 512-byte bound. A host witness can record placement with `recordExposure`. No callback asserts inclusion in a model request.
- `suggest` with an explicit `ref` reads exactly that evidence. An owner-bound `key` resolves one current executor observation or reports a gap. Otherwise use literal `terms`, `catalogVersion`, a selected `belief` if necessary and `strength` set to `raw`, `full`, `one` or `corroborated`. Evidence and callable tool suggestions have distinct switches. Current counterevidence, raw ranks and displaced candidates remain inspectable. The registered tool catalog and tool dispatch are unchanged.
- `topics` requires an explicitly measured frozen `topicSample` on the reader grant and the `topicRanking` feature. [The sample schema](../../memory/topics.mjs) includes the mapping, source snapshot, file inventory revision, final event, complete measured population and approved resource dictionary. An executed failed test can count. Opens and denials cannot. The broker refuses a moved or incomplete cut. The host supplies and validates the measured inventory.
- `investigate` uses the `investigation` grant feature, literal terms, a subject and a predicate. It follows up to four matching branches to depth two, spends a shared budget of at most 20 logical reads and 256 KiB of exact bytes, folds repeated sources, returns exact citations and flags incomplete coverage. It performs no delegated model calls.

## Evidence and release limits

The tests above can be repeated from this checkout. Separately, the coordinating evaluator exercised the candidate with real signed-out Codex and Claude Code processes in disposable profiles, using a scripted loopback provider. Both clients exercised long overlapping context, simultaneous held changes, changed guidance during a hold, scoped reread, acknowledgment and deletion. In the independent observer trials the evaluator accounted for 16 callbacks per client, recovered three approved excerpts after process restart, excluded the unrelated control and checked each recovered calculation against five unseen inputs. Those external profiles, scripts and captures are outside this repository. These observations establish behavior for the supplied fixtures. They do not establish production delivery, autonomous model quality, economic value or general rollout readiness.

- A shared service for mutually untrusted users, remote replication, formal host attestation, private-account migration, crash recovery across machines and complete physical erasure remain outside this pilot. Never treat memory as permission to execute or release. Secure deletion settings and expiration on access provide no claim about backup media. The external authority itself must remain trustworthy.
- A local evaluator supplies independent executor, publishing and verifier credentials. Failure to classify or authenticate a source must leave that input disabled. The broker serializes operations. Performance under load, exhaustive crash and resource-pressure tests, hostile timing channels, native compaction with a live model, behavior trials and authenticated remote transports remain unqualified.
- The [internal Decision Wiki package](../../packages/decision-wiki/UPSTREAM.md) retains the original license, decisions and tests. The original dependency remains pinned for comparison. Use one hook owner, isolated profiles and fresh sessions. Keep existing installations unchanged. An interrupted writer may leave an empty `.decision-write` lock directory. Stop writers, inspect the ledger, index and pages and resolve the interruption before removing the lock. Never restore an older wiki over newer decisions.
- The [gateway](../research/project-memory/gateway.md), automatic context injection, embeddings, private collection, universal user adoption and held-out model experiments are separate decisions. This build enables none of them by default.
