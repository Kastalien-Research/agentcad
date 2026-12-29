# Local project memory

Use [the research specification](../research/project-memory/README.md) to
evaluate this candidate. It implements a **single trusted device** with a
private store for each actor, a separately authorized shared project store
and a local coordination authority. Ordinary setup starts none of them.
No model account, background service, installation or network connection
is needed for the first test.

## Begin with the missing handoff

Run these commands in the Unicomplex checkout. Development used Node
22.21.1 and pnpm 11.18.0. Use Node 24 for the standalone wiki.

```sh
pnpm install --frozen-lockfile
pnpm test:memory:recovery
```

The [test](../../scripts/test-memory.mjs) creates a disposable Git checkout,
a second worktree and an isolated enrollment. It binds an unassigned observer,
runs three read-only calculations and supplies callbacks in each supported
host shape in separate runs. The observer departs without a close event.
A new process using only the successor’s credential queries sessions,
turns, search, SQL and exact bytes. The expected sequence is

```text
UC_OBSERVATION invoice failed 1250
UC_OBSERVATION invoice failed 125
UC_OBSERVATION invoice passed 12.5
```

The unmarked line must be absent. Coverage stays open. These are **returned
observations**, even if they contain the word “passed”. Only a trusted
executor can record the outcome of a test. For the full disposable suite,
including separate MCP and Code Mode stdio clients, run `pnpm test:memory`.

## Bind an approved project

For an operator-approved, already enrolled checkout, `PROJECT` is its
absolute path. `STORE` is a **new** directory outside any Git checkout
whose parent exists. The example below opts into local observation bodies
only. Use a dedicated local account for sensitive work. An owner can
administer grants and purge content. Grant readers separately.

```sh
pnpm build:wiki
printf '%s\n' '{"capture":true,"bodies":true,"bodyKinds":["observation"]}' |
  pnpm memory init "$STORE" "$PROJECT"
```

Save the returned `file` path as `OWNER`. The file holds a bearer token.
Use only owner-controlled launchers, keep credentials outside model inputs
and project files, and never pass their contents as command arguments.
A grant returns a distinct `file` and an `identity` for revocation.

```sh
node -e 'console.log(JSON.stringify({
  actor:"probe",host:"cooperator",session:require("node:crypto").randomUUID(),
  tree:process.argv[1],destination:"local-host",roles:["capture","read"],
  expires:Date.now()+3600000
}))' "$PROJECT" | pnpm memory grant "$OWNER"
```

Set `WORKER` to that grant’s `file`. These two operations can run in
separate processes. Reuse a mutation key only for the identical input.

```sh
pnpm memory capture "$WORKER" <<'JSON'
{"key":"sample-1","event":{"kind":"observation","native":"n1","turn":"t1","text":"Invoice units changed."}}
JSON

pnpm memory request "$WORKER" <<'JSON'
{"schema":"uc.memory/1","requestId":"r1","op":"capabilities","params":{}}
JSON

pnpm memory request "$WORKER" <<'JSON'
{"schema":"uc.memory/1","requestId":"r2","op":"search","params":{"terms":["invoice"]}}
JSON
```

`pnpm memory help` lists commands. `configure OWNER` accepts a partial JSON
policy on stdin. See [authority.ts](../../src/memory/authority.ts) for
the accepted fields. Use `revoke OWNER IDENTITY` to stop new operations.
Project moves need fresh authority and bindings. Normal Unicomplex and wiki
enrollments keep their original behavior.

| Control | Effect |
| --- | --- |
| `capture`, `bodies`, `bodyKinds`, `binary` | Opt in to the typed intake and selected payload classes. `reported` covers agent reports and declarations. The binary option is for explicitly approved bytes. |
| `release`, `standing`, `projectReads` | Authorize publication separately. A launcher with `share` can automatically release eligible event kinds listed in `standing` or use explicit `publish`. Project queries also need the `project` role and `audience:"project"`. |
| `imports` | Allows the explicitly bound, metadata-only Hub journal adapter. No transcript backfill or private journal bodies. |
| `sql`, `state`, `models`, `packets`, `evidence`, `tools` | Independent opt-ins for structured SQL, derived state, model-facing reads, host packets and the two suggestion lanes. No automatic injection or external processors. |
| `retentionMs`, `capacity` | Initial defaults of 24 hours and an estimated 64 MiB per history store. Existing events retain their admission deadline. A quota failure is explicit. Registry and channel records have a separate lifetime. |
| `intervalMs`, `windowMs` | Research values of 30 and 120 seconds, captured at posting. Only a running cooperating host can actually dispatch a wake. |

### Native callback route

Use one credential per host session and child. Configure a trusted launcher
to supply `UNICOMPLEX_CAPTURE` as its file path and invoke
`node /absolute/path/to/plugins/unicomplex-impact/dist/memory-observer.cjs`
as a **separate observer** on supported callbacks. It emits no hook decision.
For unknown session IDs issue a one-use grant whose session starts with
`reserve-` followed by a random UUID. Only `SessionStart` can bind it.
Use `host:"codex"` or `host:"claude"`, the canonical worktree and a `capture`
role. Include `share` and a standing grant only for authorized destinations.

Supported events are `SessionStart`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `PostCompact`, `Stop` and `SessionEnd` where supplied.
The observer takes metadata and at most the first explicitly marked Bash
output line matching `^UC_OBSERVATION [A-Za-z0-9 ,.%-]{1,240}$` in an output of
at most 16,384 code units. Authorize the emitting commands before using
this route. A marker is a convention, never proof of safety or execution.
Prompts, command bodies, general stdout and transcripts are outside this
route. An absent callback cannot establish a denial, close or success.
The observer reports errors on stderr and leaves coverage partial.

For disposable, already enrolled projects under the system temporary
directory, the calibration helper issues one-hour grants. Register the
observer command only in the isolated host profile. `DIR` must be new.

```sh
node --import tsx scripts/memory-demo.mjs prepare "$DIR" "$PROJECT" codex "$OTHER_WORKTREE"
# The child launcher supplies UNICOMPLEX_CAPTURE="$DIR/observer.json".
# After that session, run the following from a fresh process.
node --import tsx scripts/memory-demo.mjs recover "$DIR"
```

The second command uses `successor.json`. The same credential supports
`pnpm memory request`. [The recovery test](../../scripts/test-memory.mjs)
also shows how to exercise this route without configuring a client.

## Read and verify the evidence

Use `uc.memory/1` with `schema,requestId,op,params`. Put an optional
continuation `view` alongside `params`. The broker checks the live grant
on each call. Native CLI JSON rejects duplicate keys and lossy integers.
The MCP SDK parses its own JSON framing. A new session needs to negotiate
`capabilities` again. Discovery depends on the credential and policy.

* Use `sessions`, `turns`, `coverage`, `search` and `neighbors` first.
  `select` returns a bounded selection. A `next` token is single-use for
  the same query. Tokens expire after at most 60 seconds and are fenced
  by authority, policy, retention, identity, scope and destination.
* `read` takes `{ref,lo?,hi?,encoding?}`. Half-open byte ranges are at most
  64 KiB. Base64 reassembles the exact representation, including binary
  content. Text requires UTF-8 and complete graphemes or returns
  `BYTE_BOUNDARY`. Compare the SHA-256 digest of the reassembled bytes.
  The handle contains opaque authority, project, vault and event components.
  It conveys no access. Readability ends on withdrawal or expiry.
* `describe` takes a logical `table`. The [query worker](../../scripts/memory-query.mjs)
  parses a limited SELECT grammar in a separate Node permission process.
  It accepts an optional equijoin, comparisons against `?` bindings, grouping,
  ordering and `count/min/max/length/coalesce`. Caller SQL never runs
  against SQLite. Limits include 2,000 input events, 4 MiB serialized input,
  5,000 joined rows, 50 output rows, 16 KiB output and a 500 ms deadline.
  A deadline returns `BUSY` and other worker failures return `UNAVAILABLE`.
  Neither releases partial output or retries automatically. Disallowed
  statements return `QUERY_REJECTED`. Narrow the selection on `LIMIT`.
  For example, the following query groups
  known executor results separately from unknown outcomes.

```json
{"schema":"uc.memory/1","requestId":"q1","op":"query","params":{"sql":"SELECT result, count(*) AS n FROM actions GROUP BY result ORDER BY result"}}
```

* `investigate` partitions by session and run, reopens candidate spans
  and reports support origins and omitted groups. It uses at most four
  groups, four hits each and 256 KiB. It makes no model calls.
* A model-facing grant requires `destination:"model"` and policy `models`.
  Use `node --import tsx scripts/project-memory.mjs mcp "$FILE"` for native
  `memory_*` tools and task resources, or replace `mcp` with `code-mode` for
  `tb.memory.*`. Run one process per principal. Code Mode exposes a dynamic
  catalog and allows only one mutating operation in a call with memory.
  Keep only locators in `tb.vars`. A reconnect clears session variables.
  The ordinary HTTP server receives no credentials.
* To recover a lost intake acknowledgment, call `receipt` with
  `{"key":"sample-1","audience":"personal"}`. An identical retry is safe.
  A reused key with different bytes fails. `withdraw` takes `native,kind`
  for the bound source. Owner `purge` takes `audience,ref` and, for another
  actor’s private history, `actor`. Withdrawing a source removes dependent
  records. A single-store purge affects only the named representation.

### Action grounding and revisable state

Trusted `capture` can supply an [action proposal](../../src/memory/events.ts)
with `targets` and `grounding`. The CLI calls the same wiki resolver as the
plugin, records every overlapping module and freezes a mapping identity.
A `ground` report on the exact proposal can declare `cited`, `none` or
`unknown`. A missing declaration remains `unreported`. A correction must
name its predecessor. Call `sources` with either `resource` or `module`
(the returned `module@mapping`). A target-specific citation does not
automatically apply to another file. The optional `rankModules` experiment
takes measured line counts and uses only owner-tagged revisions.

An attributed `report`, `challenge` or `ground` requires the `report` role.
Keep claims, typed measurements and justifications distinct. A task and
owner-attested `scope` bind active claims. A run-bound grant additionally
needs exact, currently loaded pins. Accepted state is reconstructed from
events on each read. Two distinct trusted measurement origins and an
approved predicate can validate a claim. New doubt removes the affected
guidance by the next request. A durable veto survives expiry of a
contradictory observation.

`suggest` defaults to raw results. Strategies include `shadow`, `one`,
`full` and `corroborated`. Supply the active catalog digest for tool cards.
An explicit address or tool stays first. Suggestions cannot modify the
tool catalog, a contract or a decision. The [C/D host port](../../src/memory/trial.ts)
uses identical state packets, rechecks the cut before offering cards,
and records a witness only from the cooperating host. A changed cut
invalidates a queued offer. The host remains responsible for its actual
wiki, capacity, inclusion and submission checks.

## Publish a change and reach its consumers

Coordination works with history disabled. Use `pnpm memory channel FILE`
or `pnpm memory registry FILE` with JSON `{method,key,params}`.
The [two-actor exercise](../../src/memory/__tests__/registry.test.ts)
is executable with `pnpm exec vitest run src/memory/__tests__/registry.test.ts`.
It includes a real celld reducer and channel query with membership checks.

1. The owner uses `channel` to `assign` a task, recipient, module list,
   expected generation and expiry. For example,
   `{"method":"assign","key":"a1","params":{"task":"invoices","owner":"billing","modules":["billing"],"expected":0,"expires":1893456000000}}`.
   Use the real Hub problem ID as the task if mirroring. Each participant
   needs a `coordinate` grant. The publisher also needs `publisher`.
2. `stageEdition` takes `family,content,suite,description` and optional
   pinned `dependencies`, `assumptions` and `senderModules`. The initial
   publisher owns the family. `publish` takes `edition,change,expected,reason`.
   Start the serial at zero. Consumer `xref` records `task,family,edition,
   property,relation`, including possible use via `opened`. `seal` resolves
   an exact transitive closure and also records the required dependencies.
3. For the next publication, `previewImpact` returns consumers. `advance`
   with `contact` opens the conversation ahead of publication. `publish`
   rechecks owners, advances the head and returns contacts immediately.
   It can carry `contact` itself. Otherwise a workspace notice opens a
   request and records the missing producer contact. `contact` can add
   the producer’s message later. Each exchange measures that delay.
   Repeating a check reuses earlier requests.
4. The recipient reads `thread`, then sends an addressed `post`. A reply
   needs the current `task,generation,parent,body,request`. A receipt-only
   answer uses `disposition:"seen",request:false`. A counterproposal or
   question can set `request:true` and starts a fresh schedule. A reply
   never acknowledges a Hub impact or approves an output.
5. A cooperating host with the `watch` role reads
   `pnpm memory watch FILE` as NDJSON. Use `once` after `FILE` for a single
   poll. The host must deduplicate by `ping`, dispatch to its bound recipient
   and record actual inclusion separately. Messages persist across process
   restarts. An elapsed window leaves the request unacknowledged. A new
   owner receives outstanding requests under the new assignment.
6. `checkReferences` compares checked and contiguously reviewed positions,
   outstanding changes, loaded pins and current heads. `review` records an
   assessment independently from receipt. An owner can configure
   `{"trackedSources":{"currency":{"family":"units","path":"src/currency.txt"}}}`.
   A cooperating runner calls `sample FILE` with `source,edition,key` at
   chosen checkpoints. The file must be an approved regular file up to
   256 KiB. Changes create drift notices. Equal samples cannot rule out
   intermediate changes. No directory scanning or automatic polling.
7. Use `inspect`, `compare`, `resolve` and `seal` to review edition bytes
   and the dependency closure. A new head leaves existing pins untouched.
   `adopt` requires a successor manifest and the current attempt number.
   The runner’s `attestConsumption` verifies exact loaded bytes for each pin.
   The independent verifier’s `verifyOutput` and `commitAcceptance` bind the
   actual output, target, manifest, attempt, checks and authority generation.
   A changed registry cut fences a short-lived proof. A `withdraw` stops
   further use at this authority. External test, decision and impact checks
   require a trusted verifier. A receipt records local contract evidence only.

`mirror FILE http://127.0.0.1:1731/mcp/modern` takes `{"message":"ID"}`.
The grant must bind a Hub agent, workspace and `hub` role. It posts a
sender’s own message into the affected problem and verifies author, ID and
body with a readback. Retry with the same message after transport ambiguity.
A workspace fallback has no producer signature. `import` uses the same URL
and a separate `import` grant for a declared `epoch,start,tasks,head?`.
It checks contiguous sequences, source identities and lease freshness.
The archive never drives the impact cursor. The local channel is authoritative
for the new receipts. Plain Hub text cannot authenticate them.

### A new question can hold an edit

Set `UNICOMPLEX_COORDINATION` to the bound recipient’s credential path in
the trusted host launcher. This is independent of `UNICOMPLEX_CAPTURE`.
The [wiki hook](../../packages/decision-wiki/src/core/hooks.ts) compares
the unanswered request positions for the acting context and matched
modules. On a new question, it holds overlapping changes and redelivers
all governing globals and module decisions, full rationales and reversals.
The channel text is labeled untrusted. Only the final verified delivery
boundary advances the position. A new message or replacement during
delivery triggers rechecking. A receipt before the attempt avoids an
extra hold. A reminder timeout leaves the request unanswered and eligible
for a reread. Assignment expiry ends that task’s subscription until
reassignment, preserving the unresolved request for its successor. Other
live requests in the same module still apply. Missing or inconsistent
assignment records in scope, or an unavailable authority, hold the change.

For a fresh temporary enrolled wiki, set the launcher’s credential path
to `$PAIR/reader.json` before session start. Use a new `PAIR` directory.
Bind immediately after learning the actual session ID and before any edit.

```sh
node --import tsx scripts/memory-pair.mjs bind "$PAIR" "$PROJECT" claude "$SESSION" billing
node --import tsx scripts/memory-pair.mjs post "$PAIR" "Which units should the importer use?"
node --import tsx scripts/memory-pair.mjs read "$PAIR"
node --import tsx scripts/memory-pair.mjs ack "$PAIR" "$MESSAGE"
```

Use `codex` for the other host. [Decision Wiki](decision-wiki.md) still
owns delivery. Install a single hook owner. The [standalone package](../../packages/decision-wiki/)
retains its MIT license, its own CLI and Claude Code hook lifecycle.
The original dependency stays pinned. Both new writers use the same
ledger lock. Check the package README before recovering an interrupted write.

## Reproduce the checks

```sh
pnpm test:memory:recovery
pnpm test:memory
pnpm test:wiki
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
# With Node 24
node --test --test-concurrency=2 packages/decision-wiki/test/*.test.ts
```

The checks exercise [history and withdrawal](../../src/memory/__tests__/history.test.ts),
[feedback and eligibility](../../src/memory/__tests__/feedback.test.ts),
[XREF and reminders](../../src/memory/__tests__/registry.test.ts)
and [independent transports, process death and competing wiki writers](../../scripts/test-memory.mjs).
The scripted client tests make no paid calls.

The review coordinator separately exercised signed-out Codex and Claude Code
with a scripted loopback provider and disposable profiles. Both returned
the three marked observations to a fresh process in another worktree and
omitted the unmarked control line. Both passed the pending-message,
mid-delivery replacement, prior-receipt and unrelated-then-relevant deletion
checks. This evidence is limited to those callbacks, inputs and installations.
It does not measure autonomous outreach or the quality of model decisions.

## Boundaries and rollback

* [Storage](../research/project-memory/storage.md) uses a local SQLite
  transaction across separate files, an authority stamp, withdrawal
  barriers and transitive deletion. Losing the current authority or
  restoring an older store alone fails closed. Never restore all files
  together from an old backup. There is no authenticated cross-device
  replication, encrypted spool, automatic repair, migration or guarantee
  of physical erasure. A common OS account can read its own files.
* [Protocol](../research/project-memory/protocol.md) supports a structured
  SQL subset and explicit trusted source grants. [Grounding](../research/project-memory/grounding.md)
  covers declared actions. The observer does not infer which resources
  every native tool used. Body filtering is additional protection for
  owner-approved data. Arbitrary output cannot be safely classified.
* [Contracts](../research/project-memory/contracts.md) use one collaboration
  audience, one track per family, bounded UTF-8 artifacts, and explicitly
  trusted runners and verifiers. Wake dispatch needs a cooperating host.
  [Wiki integration](../research/project-memory/wiki-integration.md) still
  depends on supported host callbacks and tool coverage.
* [Feedback](../research/project-memory/feedback.md) operates over bounded,
  on-demand views. No [gateway](../research/project-memory/gateway.md),
  model trial, provider submission, scale benchmark or production approval
  is included. The [evaluation gates](../research/project-memory/evaluation.md)
  for reliability, utility, cost and behavior remain open.
* Stop the observer and optional readers, turn off suggestions, packets
  and model access, revoke grants and retire exposed contexts. Disable
  further publication and capture independently. Purge explicitly if
  required. Keep the current authority and assignment records while
  reconciling outstanding requests. Do not clear wiki state to bypass a
  hold. Normal setup leaves all memory integrations dormant.
