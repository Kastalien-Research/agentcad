# Project memory in a disposable checkout

This is a local research candidate. The normal Hub has no archive, observer, model connection or steering policy. An owner creates a separate authority for a test project, chooses what it may collect, then grants each adapter or reader its own credential. The Decision Wiki remains a local Markdown ledger. Neither publication nor a prompt can write a governing decision.

## Try it

From the Unicomplex checkout, use Node 22.21.1 and the locked dependencies. The successor fixture creates a Git repository, a second worktree and an isolated state directory. It removes only its own temporary directory when finished. No client installation, enrollment, model or network connection is required.

```sh
pnpm install --frozen-lockfile
pnpm build:wiki
node scripts/memory-successor.mjs
node scripts/memory-successor.mjs claude
```

A cooperating executor runs an actual invoice conversion with divisors 1, 10 and 100. It checks each result against 12.5. A new Node process handles each broker call. An unassigned worker stops with an unresolved proposal, without writing a handoff. The other identity in the second worktree finds the failures at 1250 and 125 and the successful 12.5 by listing sessions, finding literal matches, inspecting turns and joining events to sessions. It verifies bytes, six links to two overlapping modules, the incomplete call and zero matches for a private control. These two runs change adapter bindings. They do not start Claude or Codex.

To inspect an archive yourself, try this separate local example. Run the remaining snippets in the same shell. The files in `$lab` are temporary credentials and synthetic data. Keep them outside source control.

```sh
lab=$(mktemp -d)
mkdir "$lab/project"
cli="$PWD/src/memory/cli.ts"
uc_memory_trial() { node --import tsx "$cli" "$@"; }
until_ms=$(node -p 'Date.now()+3600000')
uc_memory_trial init "$lab/owner" "$lab/store" "$lab/project" <<'JSON'
{"features":["capture","text","share","team","query","coordinate"]}
JSON
uc_memory_trial grant "$lab/owner" "$lab/worker" <<JSON
{"principal":"worker","host":"codex","native":"visit","tree":"$lab/project","expires":$until_ms,"roles":["observer","executor","read","withdraw","producer","coordinate"],"bodyKinds":["test_result"],"shareKinds":["start","proposal","test_result","stop"]}
JSON
uc_memory_trial grant "$lab/owner" "$lab/reader" <<JSON
{"principal":"successor","host":"claude","native":"follow","tree":"$lab/project","expires":$until_ms,"roles":["team","coordinate"]}
JSON
uc_memory_trial observe "$lab/worker" start <<JSON
{"session_id":"visit","cwd":"$lab/project","hook_event_name":"SessionStart"}
JSON
uc_memory_trial call "$lab/worker" capture proposal-1 <<'JSON'
{"kind":"proposal","action":"check","turn":"t1","grounding":{"status":"cited","sources":[{"resource":"currency","revision":"c2","property":"amount in cents"}]}}
JSON
uc_memory_trial call "$lab/worker" capture result-1 <<'JSON'
{"kind":"test_result","action":"check","turn":"t1","body":"invoice total 12.50","result":"success"}
JSON
uc_memory_trial call "$lab/reader" search <<'JSON'
{"audience":"project","terms":["invoice"]}
JSON
uc_memory_trial call "$lab/reader" query <<'JSON'
{"audience":"project","sql":"SELECT e.ref,e.ordinal FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 25","bindings":["test_result"]}
JSON
```

The sample result above stands in for a trusted executor. A proposal is an intention, a host return records a callback, and a verified result requires an executor. Only the successor script actually runs and checks this example's arithmetic.

## Roles, custody and operations

- `init OWNER ROOT TREE` creates a new mode-0700 state root outside Git. `grant OWNER FILE` reads a [binding](../../src/memory/control.ts) from stdin and writes a new mode-0600 bearer credential. `revoke OWNER GRANT_ID` disables that credential. `configure OWNER` replaces the complete policy and invalidates prior views. It does not erase previously authorized history. Omitting features disables them. The owner credential has no history read grant.
- A private vault belongs to one principal in the authority. The project vault has a common audience. `read` covers that principal's retained private records and `team` covers the common records when enabled. The selected audience defines everything a reader can see, including search statistics. Never issue either role if the entire corresponding view cannot reach the selected destination. Separate principals, source credentials and model readers. The operator controls this machine and the trusted producer code. Do not hand a shell with access to broker files to an untrusted user.
- `observer` records host events. `executor` records dispatch, test observations and measurements. `report` submits agent-authored claims, challenges or grounding. `bodyKinds` enables named payloads with `text` or `binary`. `shareKinds` plus `share` publishes those kinds automatically when all linked premises also have public copies. Choose this rule before the first callback. `publish` can release a separate explicit copy using `publishEvidence`. Project claims and challenges may use common premises directly with `team`, `report` and explicit body and sharing approval. A private premise cannot become a project edge.
- `observe FILE [KEY]` consumes one hook JSON envelope. It emits no permission output. A trusted launcher binds the host, native session ID, real worktree, child and expiry before the observed event. Use separate bindings for each child and rebind on context changes. The adapter retains allowlisted metadata for SessionStart, PreToolUse, PostToolUse, PostToolUseFailure, PostCompact, Stop and SessionEnd where emitted. Stop ends a turn. Only SessionEnd closes the stream. It never reads transcript paths or stores host prompts, tool arguments, command text or returned bodies. It cannot observe events a client omits. No installed hooks are modified.
- A cooperating host can `call FILE capture KEY` with a typed [envelope](../../src/memory/intake.ts), including explicit gaps, turn, step, action and call. Reuse an operation key for the exact same retry. `checkReceipt` takes `{"key":"result-1"}`. Stable upstream reimports must bind the same owner-supplied `sourceEpoch` and `nativeKey` across alias changes. Without that crosswalk, limit recovery to same-stream retries. A changed duplicate conflicts, a hole requires resync and explicit `close` seals the stream.
- `withdraw` can call `withdrawEvidence` with a permitted ref, `suppressSource` with a native key before or after capture, `sweep` to drain expiry backlogs and `rebuild` with read permission to rotate a verified vault. Private withdrawal removes the shared copy and the reverse dependency closure. Direct project withdrawal requires ownership and the team role. The local control database maintains suppression and recovery watermarks separately from each vault. Restoring a stale audience file fails closed. Never roll back the control database or re-enable an unverified copy. This does not protect against a coordinated rollback of the whole machine.
- Local SQLite rollback journals commit control, evidence, chunks and audience indexes together. Readers take the same bounded writer lock for authorization and release. A 64 MiB default quota covers the admitted bodies per vault. Excess bodies become explicit quota omissions. The local trial retention default is 30 days. Logical expiry is checked on access. The tests do not certify physical sanitization, whole-device recovery, offline replication, a durable pre-intake spool or production performance. A failed before-admission observation may be lost. Roster coverage always remains unknown.

## Reading from a client

`call FILE OP [KEY]` wraps a JSON parameter object from stdin. After `pnpm build`, `node dist/memory/cli.js` is the compiled entry point. `serve FILE` accepts newline-delimited requests on stdin. Begin with the following negotiation.

```json
{"schema":"uc.memory/1","requestId":"hello","op":"capabilities","params":{"required":["sessions","search","turns","read"]}}
```

For agent access, grant a separate `destination: "model"` credential with only the approved roles from `read`, `team`, `report` and `coordinate`. Run `node /absolute/path/to/dist/memory/cli.js mcp FILE` from exactly its bound tree, over a private stdio transport. Do not put credentials into agent prompts. Native methods use `memory_OP` with `{params, requestId}`. Agent mutations require a stable request ID. In Code Mode the ID is part of the parameters. Discover `catalog.operations.memory`. These examples are separate calls.

```js
async () => {
  const page = await tb.memory.search({audience:"project",terms:["invoice"]})
  if (!page.items?.length) return page
  const {ref,range} = page.items[0]
  await tb.vars.set("invoice", {ref,range})
  return {ref,range}
}
```

```js
async () => {
  const {ref,range:[lo,hi]} = await tb.vars.get("invoice")
  return tb.memory.read({audience:"project",ref,lo,hi,encoding:"text"})
}
```

The optional session permits only evidence handles in `tb.vars`. Code Mode bounds a page to 22,000 serialized bytes. Use smaller spans or the native service for large reads. Stateless transports start with no saved variables. Hosts can inject `bindMemory(login)` as the `memory` option of a dedicated server or per-caller Code Mode runtime. The normal server receives no such binding. The current Code Mode VM assumes trusted execution. It cannot isolate a hostile program from the host.

| Operation | Useful parameters and limits |
| --- | --- |
| `sessions`, `turns`, `coverage` | Use `audience`, `session`, `task`, `run`, `kinds`, `after` and `before`. Turns require a session and accept `content: true`. Omitted and unresolved observations remain explicit. |
| `search`, `read` | Literal `terms` and a maximum of 50 hits. Pass the returned `ref` and half-open `lo, hi` to read up to 65,536 bytes. Base64 handles any byte. Text must start and end at complete UTF-8 graphemes. The response carries length and digests. |
| `select`, `describe`, `query` | Freeze a filtered selection for up to 60 seconds. Pass its `selection` token with a bound SELECT. The positive grammar compiles joins, comparisons, grouping, ordering and five allowed functions. Limits are 2,000 events, 4 MiB input, 4 KiB SQL, 32 bindings, four joins, 50 rows and 16 KiB output. Reuse a cursor only with its unchanged parameters. |
| `ground`, `sources`, `modules` | Inline a declaration on the proposal or address the same action later. Use cited, none or unknown. Missing grounding stays unreported. Correct by citing a superseded declaration. Request `module` or `resource` and optionally `revision`. The mapper uses the original tree, config and target-specific overlap. The module score accepts an explicit study population and revision tags. |
| `neighbors`, `investigate` | Traverse eligible links. For a programmatic reduction submit `scope, subject, predicate, seeds`. The controller reopens up to 20 measurements, 256 KiB and two hops. It groups instrument origins, returns conflicts, cost, missing evidence and remaining refs. No children or model calls. |

Query workers see a new in-memory database populated with approved rows only. They receive no broker connection, environment credentials or project paths. The compiler emits the only SQL the worker executes. A 500 ms external deadline, Node permissions, a V8 heap cap and SQLite allocation limits supplement the grammar. This is a local experiment. It lacks native SQLite opcode authorization, a kernel-level total memory and CPU budget and certified network isolation. Leave `query` disabled for untrusted workloads.

## Scoped requests

The independent `coordinate` feature works with all history features off. Try this continuation of the local example. It creates an assignment on the affected channel, records a possible dependency and publishes without waiting for a response.

```sh
uc_memory_trial call "$lab/owner" assign assignment-1 <<'JSON'
{"work":"invoice","owner":"successor","generation":0,"modules":["billing"],"channel":"invoice-channel"}
JSON
uc_memory_trial call "$lab/owner" createFamily source-1 <<'JSON'
{"family":"currency","owner":"worker","suite":"units","modules":["pricing"]}
JSON
uc_memory_trial call "$lab/reader" depend read-1 <<'JSON'
{"work":"invoice","generation":1,"family":"currency","property":"amount","basis":"opened"}
JSON
uc_memory_trial call "$lab/worker" stageEdition stage-1 <<'JSON'
{"family":"currency","edition":"c2","artifact":"cents","media":"text/plain","suite":"units","properties":["amount"]}
JSON
uc_memory_trial call "$lab/worker" publish release-1 <<'JSON'
{"family":"currency","edition":"c2","expectedSerial":0,"reason":"Specify amount in cents"}
JSON
uc_memory_trial call "$lab/reader" inbox </dev/null
uc_memory_trial call "$lab/reader" dispatch </dev/null
uc_memory_trial call "$lab/worker" obligations </dev/null
```

The initial request in `inbox` comes from the workspace. To follow up, the producer calls `contact` with `exchange` and `body`. The reader calls `respond` with `request` set to the message ID, `kind` such as `seen` or `not_applicable`, a `body` and an optional new `question`. Check `thread` by exchange ID. A response stops only that request's reminders. A new question starts its own schedule. Actual agent contact, dispatch, delivery, acknowledgment, negotiated terms, impact disposition and successful output have separate records.

- `watch FILE` runs a foreground consumer of the durable signal queue. It checks every 200 ms. A client bridge consumes the output and calls `transport` with `signal` and `status` set to `delivered` or `failed`. An attempted delivery has no implied receipt. The trial defaults are 30 s between reminders, a two-minute window and five seconds between unconfirmed transport retries. Missed intervals coalesce. A timeout leaves the question unacknowledged. An active bridge is required for actual interruptions.
- `propose` allows advance outreach. Reference its publication ID in `publish.proposal`. `ask` opens a new directed question. `followup` continues the thread. `confirm` records each party's terms and requires an exact match. `escalate` records a need for the owner. `rule` lets the owner relay a ruling to both parties. Reassign with the old generation. Outstanding reviews move to the successor with new message IDs. Check owner `obligations` for unresolved or unowned routes.
- To mirror to an authorized local celld workspace, bind `workspace`, `hubAgent` and `hubUrl` (loopback modern MCP), use the actual assigned problem ID as the channel, and run `hub FILE flush` for each sending identity. Workspace notices require their own bound `workspace` sender. The bridge checks assignments and reads back message, author and content by command ID. Check pending failures and retry. An arbitrary post outside the bridge cannot acknowledge a local request. `hub FILE impact ID` inspects the target's actual impact and matching journal event. `hub FILE disposition` requires explicit `impactId, disposition, note, requestId`. The optional importer reads permitted event types only from a separately granted journal epoch via `hub FILE import`.
- For a disposable **already enrolled** project with a configured wiki, use its common checkout as the authority source. Issue a `coordinate` grant with `wiki: true` for each exact native session, host, worktree and child. Set `UNICOMPLEX_STATE_DIR` to the isolated enrollment state. Run `bind-review OWNER PROJECT` once. It creates an owner-controlled pointer without changing project enrollment. With this opt-in a missing or expired route blocks a governed edit. An unanswered matched request forces a complete new delivery. A replacement, a new question during delivery or compaction causes another check. Only the host completion boundary advances coverage. Unrelated messages and repeated reminders do not cause loops.
- [The test launcher](../../scripts/review-fixture.mjs) accepts `PROJECT HOST SESSION MODULE init|ask|inbox|seen [TEXT]` via `node --import tsx` in a throwaway enrollment. It uses synthetic credentials and the real owner command. Never point it at a working enrollment. Only the bundled adapter understands this pointer. Use a single hook owner. Keep the [direct client checks](decision-wiki.md#direct-use) as a separate release gate.

## Editions and acceptance

The [registry](../../src/memory/registry.ts) keeps immutable artifacts apart from historical claims. The executable [exchange and registry tests](../../src/memory/__tests__/coordination.test.ts) demonstrate all inputs, including the c2 to c3 migration, retained outputs, loss of a post receipt and an actual file digest check.

1. The owner uses `assign` and `createFamily`. The producer stages immutable bytes and calls `previewImpact`, `propose` or `publish` against the expected serial. Direct, possible, indirect and extra affected tasks produce a review obligation. Consumers may explicitly `depend` on a property or a shared assumption.
2. A consumer calls `resolve` or `seal` with `work, assignment, roots, snapshot, environment`. Track selectors require an expected serial. An explicit edition names one immutable source. Transitive pins must agree. `adopt` compares the previous attempt generation and the sealed parent. A publication alone never changes a run. `manifest`, `inspect` and `compare` preserve historical access. An unknown compatibility relation remains unknown.
3. An owner can `trackFile` in the project. `checkReferences` compares its current bytes and enumerates intervening registry serials. A scan advances the checked position. `reviewRevision` advances the reviewed position only through contiguous dispositions. Edits made and reverted entirely between file polls are unobservable.
4. A bound runner calls `loadInputs` and `attestConsumption` with the exact manifest digest and ordered observed reads. The owner registers a test target via `setTarget`. A separate witness supplies current governance and impact clearance via `authorizeRelease`. `verifyOutput` reopens the output, compares its digest and checks required pins, suites, reviews and withdrawal state. A different release identity calls `commitAcceptance`. It repeats the checks and validates the short-lived proof. This records local historical acceptance only. The trial trusts the operator's immutable snapshot label, runner, clearance witness, expected digest and suite definitions. It provides no general build isolation, remote deployment or proof that arbitrary programs used the bytes they read.

## Evidence and experimental feedback

With `state` enabled, the broker replays a single authorized audience. A report with `kind: "claim"` needs a body and `belief` with subject, predicate, value, falsifier and optional curated terms. Include `links` to permitted evidence. Only an executor with an enrolled origin can supply a structured measurement. Two agreeing origin families can verify a proposition within the bound task, snapshot, environment and tool version. An eligible single conjecture can already guide an experiment. A reasoned challenge or contrary measurement disqualifies its path. A minimal veto survives expiry of the challenge. Private doubts stay private. A corrected assertion needs a new identity.

`state` offers claims, entities, constraints, unresolved assertions and changes. A state-enabled MCP session exposes these as dynamic resources when a task is bound. `suggest` supports `off`, `one`, `full` and `corroborated` policies. It preserves exact requests, an owner-bound current key and the independent check before optional ordering. `rank` and `tools` control the two discretionary lanes. The canonical tool list and dispatcher remain unchanged. Ambiguous explanations preserve the raw order unless explicitly chosen. The experimental catalog and allowed terms come from the owner. `packet` permits an explicit whole-claim packet capped at 512 UTF-8 bytes, using suffixes relative to its authorized base. Wiki-enabled or unqualified contexts receive no steering or packet. A cooperating trusted witness can record sequential approval, inclusion, submission and dispatch against a fresh digest. A query alone proves none of those stages.

## Coverage and limits

| Research document | Executable path | Remaining qualification |
| --- | --- | --- |
| [Overview](../research/project-memory/README.md) and [storage](../research/project-memory/storage.md) | Local authority, independent private and project vaults, retry, gap, exact recovery, purge and stale-copy refusal | No multi-device trust, offline spooling, arbitrary transcript sanitization or production retention SLA |
| [Protocol](../research/project-memory/protocol.md) and [grounding](../research/project-memory/grounding.md) | CLI, stdio, Code Mode, MCP, bounded SQL, graph links, historical mappings and optional BM25 study | No delegated model reducer, production SQL sandbox or validated module-ranking benefit |
| [Contracts](../research/project-memory/contracts.md) | Manifest closure, conditional adoption and acceptance, durable two-way requests, foreground reminders and explicit Hub bridge | Interoperability with unmanaged external senders, production runner isolation and live deployment remain unqualified |
| [Wiki](../research/project-memory/wiki-integration.md) | Shared [standalone package](../../packages/decision-wiki/UPSTREAM.md), bundled delivery and cross-writer lock | No automatic migration or installation. The old pin cannot participate in the new writer lock |
| [Feedback](../research/project-memory/feedback.md) and [gateway](../research/project-memory/gateway.md) | Typed observations, graph revision, contrasts, exact resolver, optional witness interface | No automatic model injection, proxy, embedding service or production gateway |
| [Evaluation](../research/project-memory/evaluation.md) | Deterministic failure controls, subprocess restarts, crash exits and 1,000 seeded replay orders | No paid or unprompted A/B/C/D trial, exhaustive crash campaign or production readiness claim |

```sh
# Node 22.21.1
pnpm test:wiki
pnpm test:memory
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
# Node 24.15.0
pnpm test:standalone
```

For rollback, revoke the affected credentials first. Disable ranking, packets, state, SQL and sharing as appropriate. Preserve the control database and outstanding requests. Reconcile active reviews with both parties before retiring an adapter. Never downgrade a live wiki in the middle of delivery. Restart contexts, check the predecessor can read every new decision and confirm one trusted handler. Keep writes suspended if this fails.
