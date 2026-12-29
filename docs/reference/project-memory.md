# Project history and change review

This is a local, opt-in pilot for the [project memory specification](../research/project-memory/README.md).
A trusted owner grants a host permission to contribute some kinds of evidence,
a successor permission to look through a shared copy and a reviewer a separate
channel for operational decisions. A Hub identity alone opens none of these.
Ordinary setup leaves the history service off.

## Try the cross-process handoff

Use a separate checkout on Node 22.21.1 and the pinned pnpm version.

```sh
pnpm install --frozen-lockfile
pnpm demo:memory
```

[The demo](../../scripts/demo-memory.mjs) creates a temporary Git project, an
ignored wiki config and a linked checkout. An unassigned host runs three
independent Node checks against a disposable importer. The first two fail.
The host records their outputs and a private input through separate CLI
processes. Its standing grant publishes the allowed events without a handoff.
A new principal launches a fresh stdio MCP server from the linked checkout.

The demo asserts one public session, three searchable checks, two failures,
the exact first result `invoice expected cents observed decimal` with its
newline, three turns and six citation rows across two overlapping modules.
It rejects a private reference and confirms the shared bytes disappear after
withdrawal. It uses fixture identities and a local executor. No installation,
Hub, model account or provider traffic is involved.

## Start with metadata only

Keep the service home outside every checkout. Run the following in this
checkout to try one synthetic, unassigned observer. The commands leave the
temporary directory in place for inspection. Build output includes the CLI
and the integration with the Decision Wiki package.

```sh
pnpm build:wiki
pnpm build
cli="$PWD/dist/memory/cli.js"
demo=$(mktemp -d)
mkdir "$demo/work"
home="$demo/control"
node "$cli" init "$home" "$demo/work" <<'JSON'
{"features":["capture","host","sql"],"admit":["opened","proposal","returned","stopped","closed"]}
JSON
expires=$(node -p 'Date.now()+600000')
grant=$(node "$cli" issue "$home" <<JSON
{"actor":"alice","worktree":"$demo/work","host":"codex","version":"pilot","tree":"example","session":"s1","sourceEpoch":"trial","expires":$expires,"roles":["capture","read"],"audiences":["private"],"destination":"host"}
JSON
)
profile=$(printf '%s' "$grant" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).profile')
node "$cli" observe "$profile" start <<JSON
{"cwd":"$demo/work","session_id":"s1","hook_event_name":"SessionStart"}
JSON
node "$cli" observe "$profile" attempt <<JSON
{"cwd":"$demo/work","session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_use_id":"c1"}
JSON
node "$cli" call "$profile" <<'JSON'
{"schema":"uc.memory/1","requestId":"r1","op":"query","params":{"sql":"SELECT action_ref,result,grounding_status FROM actions"}}
JSON
```

Expect `c1`, `unknown` and `unreported`. The [observer](../../src/memory/host.ts)
accepts a single hook object over stdin. A cooperating launcher can submit
observed callbacks through that path, keeping the returned JSON receipt for
its own reconciliation. Never forward that receipt as a host permission
decision. Use a stable nonce for retries of events with no tool ID. Bind each
host, native session, worktree and child separately. Missing turn IDs remain
missing. Nested calls retain distinct IDs and a parent link when supplied.
A pre-tool callback records a proposal, a successful post-tool callback
records a return, an explicit failure callback records a failure, Stop records
a boundary and SessionEnd records a close. A hold can have no post callback.

The observer ignores raw arguments, outputs, transcripts, arbitrary tool names
and system instructions. Under a separate structured grant it can resolve
supported edit targets against the approved wiki config. A cooperating
executor can attest actual dispatches, denials, results, typed measurements
and exact approved bodies using `capture` or `batch`. Generic callbacks cannot
establish the resulting files, task success, comprehension or complete
coverage of other workers. The owner must arrange forwarding for each
approved launch. The pilot does not install or globally register callbacks.

## Authority and storage

The [policy and grant schemas](../../src/memory/trust.ts) are strict. All
feature lists, admitted kinds, body classes and standing releases default to
empty. Use `init HOME WORKTREE` once with a policy on stdin. Use `issue HOME`
for each grant. The response contains a revocation ID and a path to a secret
profile. Keep the authority, profiles and archive files private to the trusted
launcher. Never paste a profile, its contents or a personal cursor in a task.

- `configure HOME` takes a complete replacement policy on stdin and changes
  the authorization epoch. `revoke HOME ID` invalidates an issued profile.
  Expiry is in Unix milliseconds. For a quiet shutdown first stop intake,
  then disable sharing and suggestions. Keep required review bindings on.
- The service checks the canonical worktree against the registered Git common
  directory, filesystem identity and existing enrollment marker. Each linked
  worktree needs its own grant. Rebind explicitly after a move or new clone.
- `capture` requires an admitted kind. `bodies` plus a matching class in both
  policy and grant authorizes text, structured fields or binary bytes.
  Preapprove the complete source class. The additional refusal filter is
  conservative and cannot detect every secret. Never submit credentials,
  wiki deliveries, hidden reasoning or unknown formats.
- `share` and the intersection of both `standing` lists publish permitted
  contributions as they arrive. The `release` role can explicitly call
  `publishEvidence` for an eligible private ref. `team` and a `project`
  audience grant allow a successor to read the project copy. Separate files,
  FTS corpora, stream IDs, addresses and indexes keep unshared observations
  out of its ranking and counts. There is one shared project audience.
- `checkReceipt` takes `native` and reports admitted, withheld or unknown.
  `reconcile` returns the next source position. Retry with the original
  request ID, native ID and content. Use `gap` with `gapSize` for known
  missing positions. A conflicting retry yields `KEY_REUSED`. A position
  hole yields `RESYNC`. Roll back the entire batch on a rejected member.
- The issuer stores independent partition stamps and source suppression
  records in `authority.sqlite`. The [vault](../../src/memory/vault.ts)
  uses rollback journals, full synchronization and attached databases for
  local atomic changes. The default retention is 30 days, checked on access
  and by `sweep`. The default 64 MiB logical content budget warns at 80%.
  Check the receipt for withholding. Budget estimates exclude SQLite overhead.
- `withdrawEvidence` with the private `ref` suppresses the source and its
  publication. `denySource` with the bound `native` ID can arrive before
  intake. Both require `erase`. The evidence closure and views disappear
  logically. Replaying the same native ID cannot restore the bytes.
  An older data file against current authority fails closed. Quarantine a
  missing or stale partition and retain the current authority and deny records.
  There is no automatic repair or secure physical erasure guarantee.

## Find the evidence

A CLI `call PROFILE` takes one `uc.memory/1` envelope with `op`, `requestId`,
optional `audience` (defaults to `private`) and operation-specific `params`.
Run `serve PROFILE` from the granted worktree to expose the same agent
operations as named stdio MCP tools with `{audience,requestId,params}`.
This requires `destination:"model"`. The server exposes cited task resources
only when graph access and a task are present. It never auto-injects history.

A trusted embedding can instead pass `memory: adapter(profile)` from
[protocol.ts](../../src/memory/protocol.ts) to `createCodeModeRuntime` or
`createMcpServer` for **one** bound connection. `tb.memory` takes operation
fields directly. Discover the exact granted operations with `capabilities`.
Use a request ID for each mutation. Keep memory and Hub mutations in
separate invocations. Keep raw bodies out of shared variables.

```js
async () => {
  const page = await tb.memory.search({ audience: "project", terms: ["invoice"], kinds: ["failure"] })
  if (!page.items.length) return page.coverage
  const { ref, range: [lo, hi] } = page.items[0]
  return tb.memory.read({ audience: "project", ref, lo, hi, encoding: "text" })
}
```

Use `sessions` and `turns` to recover surrounding work. A `verbatim` turn
window returns complete admitted members within 64 KiB, marks metadata-only
members and points oversized members to `read`. Exact event addresses bind
issuer, project, partition, incarnation and event revision. They confer no
permission. Read adjacent half-open byte ranges with `lo` and `hi`, starting
at zero, until `more` is false. Use the default base64 for arbitrary byte
ranges. Text requires valid UTF-8 and both endpoints on grapheme boundaries,
including empty ranges and the default 64 KiB page end. A split returns
`BYTE_BOUNDARY` without rounding. Node's `Intl.Segmenter` checks the complete
authorized representation. Search chooses a whole-grapheme preview within
256 bytes, which can be empty for a larger cluster. Inspect fidelity,
provenance and digest. A summary is never a replacement for missing bytes.

SQL events and turn windows share session ordinals. A selection preserves
the positions in its source view. The operator or host with capture access
to its own private stream sees receipt positions, including jumps at explicit
gaps and after retention. Other readers see dense positions over the eligible
records at the cut. A project reader cannot count private or withdrawn events
from the numbering. Reopen the selection after a withdrawal.

`describe` returns the nine logical tables. The `sql` feature enables `query`
with positional bindings, a small SELECT grammar, equality joins, grouping,
ordering, count, min, max, coalesce and length. The query compiler emits a
fresh statement over typed projections in a short-lived, permission-limited
Node process. No user SQL reaches the archive. The ceiling is 2,000 events,
4 MiB scratch input, 50 rows, 16 KiB output and 500 ms worker wall time.
The worker runs once. A deadline returns `BUSY`, a disallowed statement
returns `QUERY_REJECTED` and oversized results return `LIMIT`. An interrupted
or failed worker returns `UNAVAILABLE`. These failures release no rows.
Narrow the selection before submitting a new query after a timeout.
Node versions with SQLite authorizer support add a second preparation check.

```json
{"schema":"uc.memory/1","requestId":"r2","op":"query","audience":"project","params":{"sql":"SELECT e.session_ref,e.ref FROM events AS e JOIN sessions AS s ON e.session_ref=s.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 25","bindings":["failure"]}}
```

Use `select` with a date, task, session or literal-term filter before large
queries. Send the resulting `selection` with `query` or `investigate`.
Personal views expire after at most 60 seconds. Repeat the same filters
and limit with `cursor` set to `next`. Refresh on `STALE_VIEW`. The
[investigation](../../src/memory/investigation.ts) walks up to four roots in
a selection, two levels, twenty reads and 256 KiB of verified bytes within
a shared deadline. Supply `roots`, `subject`, `predicate` and optionally
`unit`. Check the cited roots, duplicate origins, conflicts and missing
branches. The service makes no universal inference or delegated model calls.

## Record action sources and test a hypothesis

Attach `grounding` to a host proposal or call `ground` with its `action`.
A correction supplies `replaces` with the effective declaration ref.

```json
{"action":"c1","grounding":{"status":"cited","sources":[{"resource":"invoice-guide","revision":"c3","property":"units","target":"src/api/invoice.js"}]}}
```

The declaration states what the agent relied on. A separately observed read
uses `reading`. Unknown, none and unreported remain distinct. `sources` takes
`resource` or the returned versioned `module` value. Multiple touched targets
do not imply the same sources. `coverage` lists unreported actions. A
`topics` experiment accepts a frozen module census and edition dictionary
through `rankModules`. The regression reproduces the Kubernetes example.

With approved text and structured classes, `report` can record a statement
and a working claim. Citations take `ref` and an optional byte `range`.

```json
{"statement":"Check upstream routing.","claim":{"subject":"loader","predicate":"route","value":"proxy","falsifier":"Compare a direct trace.","terms":["proxy"],"validForSeconds":900,"evidence":[]}}
```

`graph` enables `state`. The current scope combines project, task, tree,
run, environment and tools. An active run additionally requires live pins
and matching consumption attestations. The pilot validator counts distinct
trusted executor origins in the cited path. It takes two matching roots to
mark support verified. Conflicting active claims block their dependent paths,
including reports and intermediate observations. The vault records the
conflict on admission so a filter, expiry or withdrawal cannot revive the
old path. Use a fresh claim with independent support to reconsider it.
A `challenge` with a claim ref and reason, contrary measurement,
supersession or expiry also interrupts steering.

`suggest` takes `terms` and `catalog` matching the granted tools revision.
Strength defaults to `off`. An `experiment` grant plus `ranking` and/or
`tools` enables `one` or `full` within the selected lane. Inspect both raw
orders, contrary evidence, displaced items and the proposed check. Exact refs,
explicit tool choices and current binding lookup take priority. A separate
`packets` switch enables `packet` with a context epoch. `recordExposure`
requires the `exposure` feature and an executor witness. Building a packet
proves no delivery. There is no provider gateway or automatic tool execution.

## Publish, ask and reply

Enable `coordination` alone for the [registry](../../src/memory/registry.ts).
Keep administrative and executor grants away from a model. The
[disposable fixture](../../scripts/review-fixture.mjs) exercises the following
sequence against an existing disposable wiki in a directory named by `work`.
Use a **fresh** home. Replace the sample session with the recipient's real
native session ID when driving a test client. The optional last argument
to `setup` is its child ID.

```sh
review="$(mktemp -d)/service"
node --import tsx scripts/review-fixture.mjs setup "$review" "$work" codex session api
node --import tsx scripts/review-fixture.mjs ask "$review" "Please check decimal units."
node --import tsx scripts/review-fixture.mjs poll "$review"
# Use the request and exchange IDs printed above.
node --import tsx scripts/review-fixture.mjs ack "$review" "$request"
node --import tsx scripts/review-fixture.mjs channel "$review" "$exchange"
```

1. An administrator calls `reviewFamily` with a producer and suite, then
   `reviewAssign` with a consumer task, owner, affected modules and expected
   generation. The consumer can `reviewDepend` on a family, exact edition
   and property. Merely opening a document is a possible dependency.
2. The producer stages exact bytes with `reviewStageEdition`. Use
   `reviewPreviewImpact` to inspect known working dependencies and checks.
   `reviewPublish` advances the expected track head without waiting for the
   recipient. Include `delta.opening` to initiate contact. Alternatively,
   use `reviewAnnounce` and pass its `proposal` ID with the identical delta
   at publication. Otherwise the workspace posts a clearly attributed notice.
3. `reviewPoll` returns waiting requests, producer outreach and replies.
   `reviewOpen` with `followUp:true` adds a message to an unanswered request.
   `reviewReply` with `request` and `message` stops that request's reminders.
   A new `question` starts a separate request back. Use `reviewChannel` for
   the ordered conversation and producer delay. `reviewReview` records a
   substantive disposition independently. Acknowledgment proves no action.
4. The first ping is queued transactionally. A connected stdio server checks
   every 500 ms and submits due MCP notices. Default reminder slots are at
   0, 30, 60 and 90 seconds. Offline readers can recover the unresolved
   request through polling. Submission cannot prove host receipt.
5. `reviewCheckReferences` checks recorded changes independently of pings,
   optionally comparing an owner-approved relative file's latest digest.
   The reader tracks checked and reviewed progress separately. Reassignment
   fences obsolete responses and reissues unresolved reviews.

To opt into the existing Hub, bind the policy's `hub` to a loopback modern
endpoint, workspace, team run and distinct notice agent. Use the Hub problem
ID as the local task and issue a `gateway` profile with the matching
`hubAgent` to each sender. Run `relay PROFILE` separately for each sender
and the workspace. The [relay](../../src/memory/relay.ts) reports material
changes, reconciles matches, validates the affected assignment and reads back
each exact channel post. Retry after a lost reply. It never acknowledges a
Hub impact. The import role can inspect `backfillPlan`, start a fenced
`startFeed` and submit metadata pages through `import PROFILE` with `after`,
`fence` and optional `head`. Backfill requires its own switch. Only the
membership-checked Hub read supplies journal events to that bridge.

## Reproducible runs

Use `reviewResolve` with `task` and `roots` such as
`[{"family":"invoices","expected":1}]`. `reviewSeal` stores the complete
immutable closure of published editions. Mixed dependency pins are refused.
The first seal activates a run. Later seals name the parent. `reviewAdopt`
checks the active generation and starts a fresh attempt. `reviewInspect` and
`reviewCompare` expose available editions and directional compatibility.
A notice never repins the active run.

The executor submits observed edition digests with `reviewAttestConsumption`.
A separate verifier calls `reviewVerifyOutput` with output, digest map, suites,
tests and governance, impact and target receipts. `reviewCommitAcceptance`
checks the exact output, current authorization, reviews, active run and
short-lived proof in one local transaction. `reviewWithdraw` blocks use of
unsafe editions. The verifier remains responsible for actually performing
the external checks. See the [executable registry cases](../../src/memory/__tests__/registry.test.ts).

## Message-triggered wiki reread

The trusted integration can set `UNICOMPLEX_REVIEW_BINDING` on the delivery
hooks to the recipient profile returned by `setup`. Keep profiles outside
the project. Use one delivery owner. After initial delivery, an unanswered
question for a touched module causes a fresh hold for all governing decisions,
including globals and every overlapping module. Channel text is marked
untrusted. Review positions advance only after the host delivery boundary.
Compaction clears them. Another question reopens the check. A reminder
for the same ID does not. A missing configured authority holds changes.

The local [package](../../packages/decision-wiki/UPSTREAM.md) preserves
the standalone CLI, project v1 format, Markdown, tests, licensing and the
original dependency pin for comparison. Use separate profiles and artifacts.
Change releases between sessions only, retain unresolved reviews, issue full
context again and validate both readers. Roll back the integration by choosing
the earlier artifact for a fresh session. Never overwrite the current ledger
with an older snapshot. No live project cutover is part of this pilot.

The bundled tools and standalone CLI share a temporary writer lock beside the
decisions. Use a local filesystem with atomic renames and hard links, with all
writers in the same process namespace. Only one replacement of a predecessor
can win. The other writer gets the new decision ID in its conflict error.
Read the successor before deciding
whether another change is warranted. Independent appends receive different
IDs. Do not run writers from the older pin alongside the candidate.

Each decision appears only after the complete file is staged and flushed.
Index and page replacements use atomic renames. If a process stops between
those steps, the immutable decision can already exist. Inspect the ledger
and run `decision-wiki generate` to refresh derived files after validating
the records. Interrupted writes may leave hidden `.decision-wiki-*.tmp`
files. The readers ignore them. A damaged index or missing indexed record
requires repair before another append. Contenders recover a dead writer's
lock only when the recorded PID no longer exists. An ambiguous owner or
reused PID blocks writing until the lock can be verified.

## Verification and limits

```sh
pnpm test:wiki
pnpm test:memory
pnpm demo:memory
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
# Standalone package on Node 24
pnpm test:wiki:package
```

The [memory tests](../../src/memory/__tests__) cover storage, isolation,
bounded SQL, causal evidence, revision, suggestions, grounding, source
polling and two-way channel recovery through the actual cell reducer.
[Integration tests](../../scripts/test-memory.mjs) cover both host callback shapes,
compaction, parallel holds, two messages during delivery, unavailable binding,
standalone rollback and concurrent writers. The
[publication tests](../../packages/decision-wiki/test/publication.test.ts)
pause a writer halfway through each file and stop one process before publication.
CI also exercises the cross-process demo. The
[release evaluation](../research/project-memory/evaluation.md) remains open.

- Local authority assumes a trusted OS account, broker and launcher.
  Same-account hostile processes and simultaneous rollback of the authority
  and data files are outside this pilot. There is no cross-device replication,
  automatic recovery, storage migration or proof of physical purge.
- The SQL child uses process and SQLite limits. A hardened OS sandbox,
  guaranteed CPU and instruction budgets and adversarial load testing remain
  release work. Do not expose this local broker as a network service.
- Review dispatch and file checks depend on connected or explicitly polling
  clients. A latest-file check cannot recover a missed intermediate revision.
  The relay does not intercept arbitrary free-form Hub messages.
- Capture covers approved observers only. No global claims, automatic
  salience, embeddings, model delegation, hidden gateway, live model quality
  results or production acceptance follow from these local tests. Run the
  [direct client workflow](decision-wiki.md#direct-use) and remaining
  failure and behavioral trials before considering deployment.
