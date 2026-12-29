# Project memory pilot

This candidate implements a local version of the [research specification](../research/project-memory/README.md).
It uses one trusted owner process per connection and a shared authority on
local disk. A separate SQLite database and search index serve each private
actor and the approved project audience. A task assignment is optional.
**Installation leaves capture, publication, coordination and steering off.**

## Run two disposable projects

Use the locked dependencies on Node 22.21.1 and pnpm 11.18.0, in this
candidate checkout. These examples need no installed plugin, account, Hub,
gateway, model, key or production data.

```sh
pnpm install --frozen-lockfile
pnpm build:wiki
pnpm demo:memory
pnpm demo:review
```

The [successor exercise](../../scripts/memory-example.mjs) creates linked
Git worktrees. An unassigned worker runs a real units check three times,
reports two failures and one pass through the executor, then exits with an
unanswered proposal and a known gap. Its private control stays private.
A second process with a different identity gets the symptom and its own
credential. It finds the original evidence using sessions, search, turns,
SQL and an exact read. The test reads back the successor's `12.50` output.
Expected counts are 12 project events, zero control hits and one missing
declaration. Coverage is partial. The example has no summary or handoff.

The [review exercise](../../scripts/memory-conversation.mjs) creates two
cooperating host listeners and no archive. Consumer B only opened a document.
Producer A publishes the next edition before any reply. B receives a possible
dependency notice. A receipt leaves reminders eligible. B asks a question,
A receives it and answers. Both requests have acknowledgments and agreement
is still null. The example reports how late A's own opening came relative to
publication, excluding the workspace's alert.

## Bind a cooperating host

[Desk](../../src/memory/base.ts) is the owner interface. Keep its state root,
credentials and all control calls outside both checkouts and outside model
input. Use `projectLocation` from the existing plugin on an explicitly
selected, previously enrolled fixture. The demos show complete provisioning.

1. Call `Desk.initialize(project, {features})` once. Use the returned home
   to open a `Desk`. Enable only the rights needed by this project. New
   databases have no rights by default. A session grant is intersected with
   the live project flags on every call.
2. Call `new Archive(desk).provision()` for the project audience and
   `provision(actor)` for a separate private audience as needed. Coordination
   alone needs neither database.
3. Use `desk.bind` with the authenticated actor, host, native session,
   optional child, real worktree, tree identity, environment, adapter and
   tool version and a finite expiry. Bind the task, run and attempt when
   applicable. Supply independent credentials with `desk.issue(sid, role, rights)`.
   Roles include `host`, `executor`, `reader`, `reporter`, `publisher`,
   `coordinator`, `verifier` and `importer`. Never give an agent the control
   surface or executor credentials.
4. Place one JSON profile per role in a private directory with file mode
   0600 and keys `home`, `token` and `view`. Use `private` or `project` for
   the view. Run `node scripts/memory-sidecar.mjs MODE /absolute/profile.json`
   from this checkout, or use an absolute script path in the bound worktree.
   All connections must use the same isolated `UNICOMPLEX_STATE_DIR`.

| Mode | Boundary |
|---|---|
| `observe` | Trusted capture, one `uc.observation/1` envelope per line. A project write needs `capture`, `project` and `publish`. Plain diagnostic text needs `bodies`. Binary requires a separate `binary` executor grant. |
| `agent` | Reader or reporter. One `uc.memory/1` request per line. A reporter can add a declaration, observation, claim or challenge when granted capture and bodies. |
| `mcp` | Start in the bound worktree with an explicit `model` destination and right. Registers only granted `memory_*` tools, `tb.memory` in Code Mode and a task claims resource where available. No automatic prompt insertion. |
| `review` | Typed registry and review calls on `uc.review/1`. Supply `args` as the method arguments after the credential and command key. The launcher supplies the credential. |
| `listen` | A host with `coordination` receives only its addressed `uc.ping/1` notifications on stdout. Keep the pipe open while connected. A listener checks immediately, then every 200 ms. Stop it with SIGTERM. |

Example lines for the first two modes follow. Send each to its own connection.
Retries reuse identical identifiers and content.

```json
{"schema":"uc.observation/1","events":[{"kind":"proposal","nonce":"n1","action":"a1","call":"c1","turn":"t1","targets":["src/api/item.ts"],"grounding":{"status":"cited","sources":[{"resource":"currency","revision":"c2","property":"amount unit","target":"src/api/item.ts"}]}}]}
{"schema":"uc.memory/1","requestId":"r1","view":"project","op":"sources","params":{"resource":"currency","revision":"c2"}}
{"schema":"uc.memory/1","requestId":"r2","view":"project","op":"query","params":{"sql":"SELECT result, outcome_ref FROM actions WHERE result = ? LIMIT 10","bindings":["failed"]}}
```

Code Mode uses direct parameters. The named MCP tools wrap these parameters
in `params` and take a top-level `requestId` for mutations. Use one mutation
per execute call, separate from thought, session and Hub operations. Variables
live only in the current runtime. Store a small locator, keeping its audience.

```js
async () => {
  const hits = await tb.memory.search({ terms: ["discrepancy"], kinds: ["test_result"] })
  if (!hits.items.length) return hits.coverage
  const { ref, range: [lo, hi] } = hits.items[0]
  await tb.vars.set("check", { ref, lo, hi })
  return tb.memory.read({ ref, lo, hi, encoding: "base64" })
}
```

### History and evidence

- `capabilities` and `describe` disclose the authorized operations and logical
  schema. `sessions`, `turns`, `coverage` and literal FTS5 `search` expose
  only admitted work. A callback return, denial, timeout and verified executor
  outcome remain distinct. An open stream may have missed events. Search
  excerpts use the index's actual match in the original UTF-8 bytes, with
  whole graphemes and a 256-byte budget. If the first matching grapheme
  alone exceeds that budget, the hit retains its evidence handle without
  a text excerpt.
- `read` checks the full object and digest. Use half-open byte ranges up to
  65,536 bytes. Binary and arbitrary cuts use base64. Text checks both endpoints
  against the complete UTF-8 grapheme sequence and returns `BYTE_BOUNDARY` on
  a split. A handle confers no authority. `neighbors` follows typed links.
- `select` freezes permitted references for `query`. Pages use expiring
  cursors bound to the connection, operation and filters. Paging never
  extends the original 60-second deadline. A withdrawal invalidates cursors.
  A change of cut invalidates a selection or live state cursor. Reissue
  the query after `STALE_VIEW`, including when a supporting claim expires.
  Frozen history retains its order across later admissions. Default page
  size is 8 and maximum is 50. The logical projection caps at 2,000 events.
  Larger projections decline SQL and conditioned ranking. Narrow searches
  and direct reads remain available. There is no million-row performance claim.
- [SQL](../../src/memory/sql.ts) reconstructs SELECT over named columns of
  approved relations, equality parameters, inner joins, grouping, counting
  and ordering. It passes only projected rows to a separate in-memory SQLite
  process under Node permissions, an empty environment, 500 ms timeout, 4 MiB
  input and 16 KiB reply limit. Unsupported statements return `QUERY_REJECTED`
  before launch. A timeout returns `BUSY`, an input or output overflow returns
  `LIMIT` and other worker failures return `UNAVAILABLE`. Failed attempts
  release no rows and never retry automatically. The worker has no broker
  attachment. This is a restricted analytical dialect.
- `ground` appends a declaration or a correction naming its predecessor.
  `sources` walks either way from an exact resource revision or qualified
  module returned by the first lookup. Only target-specific citations resolve
  through the wiki mapping at capture. Explicit none, unknown and omitted
  declarations differ. Curated associations have a separate basis. The
  optional `moduleScores` comparison requires measured sizes, complete coverage
  and an independently supplied, frozen topic dictionary.
- `report` and `challenge` create agent-authored records. `state` rebuilds
  the scoped claim graph from source events and vetoes. The included diagnostic
  validator expects executor measurements in the exact form
  `subject predicate value`. Two distinct trusted observation origins can
  support a verified claim. Copies, disallowed scopes, stale dependencies,
  unsupported intermediates and partial citations cannot add independent proof.
  `investigate` performs a bounded local reduction with up to four roots,
  depth two and shared budgets. It returns unresolved paths and uses no models.

### Capture boundaries and cleanup

Use [the observer](../../scripts/memory-observer.mjs) only in an isolated
native profile with a disposable state directory and synthetic enrolled
project. The example simulates two host callbacks. A real profile passes its
actual stdin to the same `hook` command for each supported event. Give each
client its own fresh project and profile. Do not replace wiki hooks.

```sh
T=$(mktemp -d)
export UNICOMPLEX_STATE_DIR="$T/state"
mkdir "$T/example"
P=$(cd "$T/example" && pwd -P)
node plugins/unicomplex-impact/project.mjs enable "$P"
PROFILE=$(node scripts/memory-observer.mjs prepare "$P" codex)
printf '{"cwd":"%s","hook_event_name":"SessionStart","session_id":"fixture"}\n' "$P" |
  node scripts/memory-observer.mjs hook "$PROFILE"
printf '{"cwd":"%s","hook_event_name":"PreToolUse","session_id":"fixture","tool_name":"Bash","tool_use_id":"one"}\n' "$P" |
  node scripts/memory-observer.mjs hook "$PROFILE"
node scripts/memory-observer.mjs inspect "$PROFILE"
```

The one-hour fixture binds the first parent session and identifies children
separately. It accepts `SessionStart`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `PostCompact`, `Stop` and `SessionEnd` where the
client emits them. Only structural metadata is admitted. Arguments, results,
wiki payloads, transcripts and direct evidence of execution are outside this
observer. A failed callback reports incomplete coverage and cannot grant an
edit. The observer does not guarantee delivery of missing callbacks or invent
their outcomes. Separate cooperating executor instrumentation supplies bodies.

Use `Desk.revoke` or `detach` to end access. `configure` controls the switches
independently. Turning off capture preserves old records. Use `Archive.publish`
to release one approved self-contained observation under a fresh shared
address. `purge` withdraws the record, dependent evidence, shared copy and
cached pages. `denyNative` also suppresses a known source before first
arrival. Maintenance stays available with capture disabled. Expiry runs on
access and public copies have no longer lifetime than their source. An older
vault restored against current authority fails the transaction stamp check.
Keep the failing copy isolated and use a fresh incarnation if provenance
cannot be reconciled. Do not roll authority or grants back with the data.

## Delivery and wiki review

The [review ledger](../../src/memory/review.ts) requires `coordination` and
works without an archive. A coordinator assigns a task to its current owner,
affected modules and actual task channel. Record a `reference` with its exact
edition and property. An observed opening can justify a possible match.
A verified load requires an executor or host witness. Live scopes and
assumptions, recorded uses, transitive output dependencies and a producer's
additional tasks all contribute reasons.

`Registry.create` registers a family and verification suite. `stageEdition`
stores immutable bytes, descriptor, semantics, dependencies and tests.
`previewImpact` can record authorized advance outreach. `publish` checks the
expected serial and commits the new head with its review obligations.
Publishing before a response is allowed. Use `track` and independent `poll`
calls for approved files. They detect current byte changes and cannot detect
an intervening change reverted between polls. `checkReferences` walks the
publication journal separately, retaining distinct checked and reviewed
positions. Neither path updates a consumer's inputs.

A first `seal` starts the run under the resolved closure. A replacement
manifest needs a parent, then explicit `adopt` with the expected generation.
`restart` fences old attempts. `inspect` and `compare` expose bytes and
directional compatibility evidence. `attestConsumption` records an observed
load against a specific run, attempt, digest and property. The independent
verifier supplies actual output, checks, coverage and governance evidence to
`verifyOutput`. `commitAcceptance` rechecks the output and short-lived fence.
The verifier is trusted to run the checks. This package does not deploy code.

Use `inbox` and `channel` for status. Missing owners, missing routes and local
checks stay visible. `report` also works for material changes outside the
registry. Supply authorized outreach at publication or use `open` to follow
the workspace fallback. `question` starts a fresh request. Only the intended
current recipient can `reply` to the request. A linked answer may ask a
counterquestion. `settle` records matching terms or a coordinator's ruling.
Receipts, acknowledgment, settlement and output verification are distinct.

`Delivery.dispatch` immediately offers committed requests to a cooperating
transport. `listen` is the independent pipe adapter. Run one active transport
per recipient and deduplicate by ping ID. A successful pipe write is only a
dispatch. `received` separately records observable receipt. The illustrative
clock schedules reminders at 30-second intervals within two minutes. The
restart test observes seconds 0, 30 and 60, acknowledgment at 65 and no ping
at 90. Overdue intervals coalesce and late acknowledgments remain possible.
Example review inputs use separate role profiles.

```json
{"schema":"uc.review/1","op":"inbox","args":[]}
{"schema":"uc.review/1","op":"channel","args":["EXCHANGE_ID"]}
{"schema":"uc.review/1","requestId":"reply1","op":"reply","args":[{"request":"REQUEST_ID","body":"Seen."}]}
```

For a preauthorized Hub route, add `hub` with `url`, `workspaceId` and
`teamRunId` to the trusted profile. Use real Hub agent IDs for local actors
and the affected problem ID for the channel. `hubReport` takes a change ID,
uses `recordWorkChange` and checks `listImpacts`. Review any extra matches
and explicitly assign missing local responsibilities. `hubFlush` takes an
exchange ID, rechecks the problem owner and posts only the caller's messages
or explicitly attributed coordinator notices. It reads the exact message back
before marking it stored. Repeat it after ambiguous responses. `hubRead`
checks posted IDs. Both ends use the same local authority. This adapter does
not infer acknowledgment from arbitrary Hub prose or issue
`acknowledgeImpact`. The separate `FeedImporter` accepts a preapproved
membership-checked full feed, rejects sequence holes and late writers and
imports only structural events. No live Hub route is configured by either demo.

In a wiki-enabled project, a coordination marker requires a bound host session.
A new scoped request reopens delivery of globals, overlaps, full rationales and
reversal conditions. The message appears separately with the author and reply
route. The host boundary advances coverage. Reminders reuse the request.
Acknowledgment before the attempt removes that trigger. Acknowledgment
during delivery leaves the hold intact. Unknown binding or failed scoped
lookup holds the change. Suspending coordination deliberately keeps the marker
so a failed check cannot silently release work.

For the [native fixture](../../scripts/memory-live.mjs), use a second fresh
synthetic enrollment with `.claude/decision-wiki.json` and a controlled
`UNICOMPLEX_STATE_DIR`. After `pnpm build:wiki`, run these commands from
the candidate checkout. Bind the actual host session after launch. Replace
`codex` with `claude` for Claude Code and use the affected module name.

```sh
node --import tsx scripts/memory-live.mjs init "$P"
node --import tsx scripts/memory-live.mjs bind "$P" codex "$SESSION_ID"
node --import tsx scripts/memory-live.mjs post "$P" billing "Can the importer still read c2?"
node --import tsx scripts/memory-live.mjs read "$P" "$EXCHANGE_ID"
node --import tsx scripts/memory-live.mjs ack "$P" "$REQUEST_ID"
```

Use the returned `exchange` and `request`. Check the actual host context,
both files during each hold, saved records and the channel after retry.
Keep one delivery owner per project. See the [package guide](../../packages/decision-wiki/README.md).

## Feedback and evaluation limits

Only a trusted cooperating host can supply an `Experiment` to `new Reader`.
The [feedback checks](../../src/memory/__tests__/feedback.test.ts) show the
raw, full, one-slot and corroborated treatments. A scoped working conjecture
can reorder both independent lanes. An exact binding or explicit choice wins.
The response exposes the raw ranking, displacement, counterevidence, check
and stamp. A challenge or conflicting measurement suspends influence before
the next suggestion. `submit` requires separate model and packet rights and
a live host gate, then validates the current stamp synchronously. A host can
record distinct `exposure` stages and usage. This build sends no traffic to a
model, offers no gateway and makes no efficacy or billing claim.

The following are verification commands for the candidate. The HTTP tests and
event parity checker require local sockets. The last command uses Node 24.

```sh
pnpm test:wiki
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
node --test --test-concurrency=3 packages/decision-wiki/test/*.test.ts
```

Local verification covered 774 Vitest checks including 38 memory cases,
13 bundled wiki checks and 92 standalone tests. The memory suite includes
independent processes, interrupted admission and lost replies, private
controls, deletion, stale restores, callback races, grapheme cuts, SQL
rejection and worker deadlines, a real stdio MCP client, revocation,
changed beliefs, reminder timing and the celld reducer. Scripted native
client exercises use separate
temporary profiles and a loopback provider. They test host boundaries and
saved artifacts. They cannot establish voluntary agent behavior.

**Release remains gated.** This pilot assumes a trusted operating-system
owner, trusted local launcher and trusted adapters. It does not isolate
arbitrary hostile programs with the owner's filesystem privileges. Use
explicitly approved diagnostic classes only. The body filter is conservative
and cannot identify every secret or reconstruct omitted data. The prototype
has no durable offline sender spool, shared remote authority, automatic
migration, physical erasure guarantee, protection from simultaneous rollback
of the authority and all data, or general repair tool for corrupted ledgers.
Private and project are the supported audience classes. Admission order,
unconfirmed delivery and unavailable coverage limit conclusions. The native
metadata observer and the coordination fixture have separate launchers.
Performance at scale, both unassisted native outreach directions, unrelated
installed-project isolation, longitudinal utility and the held-out model
experiments in the [acceptance plan](../research/project-memory/evaluation.md)
remain open. Leave use on disposable projects until those gates are addressed.
