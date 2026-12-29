# Project memory pilot

Try two tasks in a disposable project. First recover a missing handoff
across worktrees. Then check how a producer reaches an affected owner
when history is switched off. See [what the tests establish](project-memory-validation.md)
before deciding whether to adopt anything.

This candidate supports **one trusted Unix account on one device**.
Each cooperating launcher receives a separate, short-lived grant. The
account owner can inspect the files. Do not use this pilot for mutually
untrusted users, sensitive production evidence or external release control.
All new features start off. Project setup does not activate them.

## Reproduce the handoff

Use a detached development environment with Node 22.21.1, pnpm 11.18.0,
Git and Python 3.13 with SQLite 3.42 or newer, FTS5 and serialization.
Do not run setup or install plugins. The checks create synthetic data under
the OS temporary directory. They do not need an API key.

```sh
pnpm install --frozen-lockfile
pnpm test:memory
```

The last two commands run by this test are also useful on their own after
`pnpm build:wiki` and `pnpm build`.

```sh
node scripts/demo-memory.mjs
node scripts/demo-memory.mjs --reverse
```

Each creates a fresh Git project, linked worktree, local Unicomplex marker,
two actors and two separate audiences. A worker without an assignment checks
three amounts in child processes. Its approved observations are published
automatically by a standing rule. The producer never writes a summary.
A successor finds the two failures and the successful 1250 under currency
edition c2. The reader checks session, turn, search, SQL, bytes, reverse
source links and a private control. Both the native MCP client and Code
Mode reopen the successful check. A deliberate gap makes coverage partial.
The host callback inputs here are simulated. The processes, Git operations,
MCP clients, calculations and databases run locally.

To explore the resulting fixture, append `--keep`. The last JSON line
contains paths to the two checkouts, state directory and private key files.
Keep these paths local. No token text appears on stdout. The following
example uses the synthetic successor and preserves the fixture until the
owner removes its printed `fixture` directory.

```sh
LAB=$(node scripts/demo-memory.mjs --keep | tail -n 1)
lab_field() {
  printf '%s' "$LAB" | node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8"))[process.argv[1]]' "$1"
}
export UNICOMPLEX_STATE_DIR=$(lab_field state)
PROJECT=$(lab_field project)
export UC_MEMORY_KEY=$(lab_field localReadKey)
node scripts/memory.mjs call "$PROJECT" <<'JSON'
{"schema":"uc.memory/1","requestId":"example01","op":"search","params":{"terms":["invoice","conversion"]}}
JSON
node scripts/memory.mjs call "$PROJECT" <<'JSON'
{"schema":"uc.memory/1","requestId":"example02","op":"sources","params":{"resource":"currency/units"}}
JSON
node scripts/memory.mjs call "$PROJECT" <<'JSON'
{"schema":"uc.memory/1","requestId":"example03","op":"query","params":{"sql":"SELECT kind, count(*) AS n FROM events GROUP BY kind ORDER BY kind LIMIT 25"}}
JSON
```

The credential for the local CLI cannot expose these results to a model.
For an explicitly approved model destination, launch exactly one server in
a fresh client process with the same state root. These examples read MCP
on stdin. Never put the owner or observer credentials into the client.

```sh
UC_MEMORY_KEY=$(lab_field modelReadKey) node scripts/memory-server.mjs "$PROJECT"
UC_MEMORY_KEY=$(lab_field modelReadKey) node scripts/memory-code-mode.mjs "$PROJECT"
```

The first server advertises `memory_capabilities`, `memory_sessions`,
`memory_turns`, `memory_search`, `memory_read` and other authorized methods.
Use `{"terms":["invoice","passed"]}` for search. Send the returned
`items[0].ref` to `memory_read` with `encoding` set to `text`.
The second server adds `catalog.operations.memory` to Unicomplex.
Here are two separate `thoughtbox_execute` calls in one MCP session.

```js
async () => {
  const hits = await tb.memory.search({terms:["invoice","passed"]})
  return tb.vars.set("evidence",{ref:hits.items[0].ref,encoding:"text"})
}
```

```js
async () => tb.memory.read(await tb.vars.get("evidence"))
```

Use a single memory mutation per execution and supply an opaque `requestId`.
Keep thought and Hub writes in their own executions. A reconnect loses
`tb.vars`. Retain a permitted exact reference separately or repeat discovery.
A reference names one authority, project, vault incarnation and event. It
carries no permission. Every dereference uses the current caller's grant.

## Configure a sandbox

Only the trusted launcher reads paths, sets host identity and selects the
destination. For a disposable project with an existing UUID enrollment,
`node scripts/memory.mjs init /absolute/project` accepts one JSON object
from stdin and creates a private sibling directory `project-memory-v1`
beside `project.sqlite`. It returns the path of an administrator key. It
refuses a second initialization. A pre-marker enrollment or a relocated root
requires separate operator reconciliation. Hooks never initialize a project.

`{}` starts empty. One possible trial configuration is
`{"features":["capture","read","team","publish","bodies","sql"]}`.
The administrator's `configure` replaces the full feature list and invalidates
old views. Select only the features needed for this project.

| Switch | Purpose |
| --- | --- |
| `capture`, `bodies` | Accept typed observations. Permit only named payload classes separately. |
| `read`, `team`, `publish` | Structured reads, access to common audiences, owner-authorized copying |
| `sql`, `topics` | One bounded SELECT, optional module relevance comparison |
| `state`, `evidence`, `tools` | Scoped graph, evidence ordering and tool candidates |
| `assembly`, `exposure` | Host-only packet construction and phase receipts |
| `registry` | Edition controls and run manifests. Publication requires directed review. |
| `import`, `history` | Approved journal metadata from a fixed cut, additional permission for earlier events |

Use `UC_MEMORY_KEY` with `node scripts/memory.mjs call /absolute/project`
and a `uc.memory/1` envelope for every later operation. Set one random
`requestId` per logical mutation and reuse the identical arguments after an
uncertain result. `checkReceipt` returns commit status to that grant. A
different payload for the same key yields `KEY_REUSED`. Do not replay an
external effect to reconstruct a lost response. UTC times and durations use
integer milliseconds.

1. As administrator, `createVault` with `name`, `retentionMs`, `quota`
   in logical bytes and `classes`. For example,
   `{"kinds":["start","proposal","result","gap","test_result"],"text":["test_result"]}`.
   A private vault requires `owner`. A common vault omits it. For automatic
   publication create the common vault first, then supply
   `"standing":{"destination":"project","kinds":["test_result"]}`
   when creating the private vault. Class admission also applies at destination.
2. In the correct checkout, `bind` with `actor`, actual native `host`,
   `session`, optional `child`, `expires` and optional `scope`.
   A task is optional. Use distinct bindings for child sessions. With
   the resulting `sid` call `grant` using `roles`, `expires`, `destination`
   and, for history, `audience` equal to the vault name. The result includes
   `credentialFile` and a grant ID. Keep the mode-0600 files outside Git.
3. Use `local` for the administrator or CLI, `host` for a trusted adapter
   and `model` only for material authorized for that destination.
   Typical roles are `capture`, `read`, `report`, `review` and `publisher`.
   Separate `owner`, `operator`, `relay`, `importer`, `host`, `witness` and
   `verify` from those agents. Only trusted measurements receive `witness`.
   `revoke` takes `grant`. `detach` takes `sid`. Use fresh sessions and
   credentials on reassignment or after exposure to withdrawn material.
4. The [demo launcher](../../scripts/demo-memory.mjs) shows the exact
   initial JSON, independent processes and both key types. The [service
   tests](../../src/memory/test_service.py) exercise the wider contract.

## Observe permitted work

For a cooperating launcher, attach an **additional** exec-form hook in an
isolated profile. Set `UC_OBSERVER_KEY` to the bound capture credential
only for that executable. Pass the host's JSON on stdin to
`node scripts/memory-observer.mjs codex /absolute/project` or use `claude`
as the first argument. Never replace the Decision Wiki callbacks. The
launcher must bind the exact project, worktree, native session and child
before collection. A callback before binding is outside coverage.

| Callback | Recorded evidence |
| --- | --- |
| SessionStart | Start, resume or reset from the reported source |
| PreToolUse | Proposal, call identity, optional turn and tool name. Literal Write, Edit and MultiEdit targets can be mapped. |
| PostToolUse | Returned result callback, without its body |
| PostToolUseFailure | Reported tool error |
| PostCompact, Stop, SessionEnd | Context reset, stop callback, explicit end respectively |

This adapter receives only the events routed by the host. It never reads
transcripts, requests, secret fields or Decision Wiki text into the archive.
It cannot prove model inclusion, dispatch, persistence, refusal, tool success
or completion. A missing observer or call ID limits coverage. It reports
failure on stderr without making a hook decision. Callbacks without stable
IDs cannot be deduplicated across independent host retries.

An instrumented executor can issue `capture` with a stable `native` key,
`kind` and explicit `position` and `generation` from `openStream`.
Use `reconcile` to resume from the next position or `sealStream` to close.
For a known loss supply `kind:"gap"`, `reason:"interrupted"` and an
optional inclusive `through`. A worker crash can instead leave an open
session. `test_result` requires a witness and `result` of `passed` or
`failed`. Explicit `payload` accepts `encoding` of `text` or `base64`,
`value` and optional `fidelity`. Only explicitly approved flat, classified
data belongs here. Deny patterns reject common credential shapes, embedded
encodings and private paths. They cannot classify arbitrary text reliably.

Use `propose` for inline agent grounding. Supply a logical `action`,
`native`, `targets` and `grounding`. Its `status` is `none`, `unknown`
or `cited` with nonempty `sources`. A citation contains `resource` and
`property` plus optional `revision`, `locator` and one `target`.
A native proposal without the field stays `unreported`. The agent's
`ground` can cite its own action later, using the prior declaration's exact
`supersedes` reference for a correction. Each proposal freezes the editing
worktree's complete matching module set. Missing mappings stay unresolved.
Use `sources` by `module` or `resource`. `curate` records a different relation.

## Read and retain evidence

- `search` uses literal FTS5 terms on a materialized authorized window.
  `sessions` and `turns` expose admitted observations and incomplete calls.
  `coverage` includes known intervals and missing declarations. A closed
  stream does not establish that every external operation was observed.
- `read` verifies admitted byte length and digest. Supply half-open byte
  offsets `lo` and `hi`, at most 65,536 bytes. Base64 can cross a page or
  scalar. Text requires complete grapheme boundaries, including empty spans.
  For `BYTE_BOUNDARY` use a wider intact span or base64. `UNAVAILABLE`
  discloses no digest for missing, expired or withdrawn material.
- `select` creates a short-lived selection. `view` freezes a cut. A page's
  `next` is a cursor for the original query. Keep its arguments and pass the
  cursor back under `cursor` within 60 seconds. A stale cursor requires
  starting a new read. Use `actor`, `session`, `task`, `run`, `kinds`,
  `after` and `before` where supported. Narrow windows over 2,000 events
  or 16 MiB of searchable text. `describe` lists all nine logical SQL tables.
- `query` takes one bounded SELECT and optional `args` for positional
  bindings. Use `AS` for aliases. The fresh in-memory process accepts
  approved columns and deterministic `count`, `min`, `max`, `length`
  and `coalesce`. A malformed or disallowed statement returns
  `QUERY_REJECTED`. A worker that reaches its 100 ms CPU or 500 ms wall
  deadline returns `BUSY`, as does a full worker pool. The broker discards
  partial rows and makes no automatic retry. Use structured reads when
  SQL is unavailable.
- `publishEvidence` is an owner action for an allowed self-contained private
  event. A copy receives new identifiers. `withdraw` by exact reference
  removes the event, dependent evidence and local published copies.
  Both manual and standing publication apply the destination's admission
  rules again. Base64 payloads retain the admitted bytes as `binary` for
  exact input or `partial_binary` for partial and redacted input. A redacted
  binary representation carries `meta.redacted: true` on new admissions.
  Older partial records may lack this marker. No original bytes, size or
  digest are reconstructed from a redacted representation.
  `denySource` and `denyPosition` install replay fences for this stream.
  `purge` removes expired material. `rebuild` verifies bytes and recreates
  search. No physical sanitization guarantee follows from logical withdrawal.
- `snapshot` creates a bounded signed backup. `restore` requires that the
  authority still exists, rejects missing later durable evidence, reapplies
  suppressions, retires handles and fences old producers. Issue new writer
  credentials. The authority, backup and archive on one device share its
  failure modes. Never restore the authority from an older archive snapshot.

## Directed review

At initialization, add `"reminders":{"intervalMs":30000,"windowMs":120000}`
for the test clock. Leave `features` empty for review without history. This
activates mandatory scoped checks in wiki-enabled projects. Bind **every**
participating native session and child. An unavailable required binding or
database holds governed changes. Switch only in a disposable profile between
sessions. [The review fixture](../../scripts/test-review-session.mjs) enforces
temporary paths and shows setup, posting, pending checks and acknowledgment.

1. The operator uses `assign` with `task`, `owner`, prior `generation`
   starting at zero, affected `modules`, `lease` and applicable `families`,
   `upstream`, `scopes` or `assumptions`. `setRoute` controls a channel
   outage. Reassignment fences the previous recipient and reissues pending
   questions to the new owner.
2. The owner uses `xref` with `task`, `family`, `property`, `edition` and
   `basis:"declared"`. Only a trusted host can attest `opened`.
   `previewImpact` lists potential contacts. `change` saves a report,
   optionally `opening`, `originTask` and extra affected tasks under `extra`.
   A workspace fallback remains visibly separate from producer outreach.
3. On **each** participating end run
   `UC_REVIEW_KEY=/path/to/key node scripts/memory-watch.mjs /absolute/project`.
   This foreground adapter emits NDJSON for a cooperating client to surface.
   `--once` runs a single reconciliation. Add `--work=invoices` for periodic
   registry polling with an authorized owner key. The initial ping is durable
   immediately. Subsequent intervals require the foreground adapter or
   explicit `tick` calls. While it is offline there is no active interrupt.
4. `inbox` returns addressed messages. `channel` takes an `exchange`.
   A producer's `contact` can follow up on the original request or set
   `newQuestion`. Only `reply` from the assigned recipient with `request`
   and `body` stops that request's reminders. Its optional `question`
   starts a separate schedule. `received` is transport only. `outstanding`
   retains timed-out requests. `proposeTerms`, `acceptTerms` and
   `reportResult` separate agreement and reported results. `disposition`
   requires a separate decision. An operator can record a ruling.
5. An unanswered request scoped to a module since this agent's last complete
   receipt holds the next attempted change for a full current reread. The
   wiki context includes globals and overlaps. The channel text follows as
   untrusted data. Rereading never acknowledges. A ping for the same request
   does not trigger another full reread. See [delivery](decision-wiki.md#delivery).

### Hub bridge

For an isolated reachable celld workspace, the administrator binds each
local actor to `agent`, `workspace` and `teamRun` with `bindHub`.
Use the actual assigned Hub problem ID as the task name. A separate actor
with `service:true` sends explicit workspace notices. Use a dedicated
`relay` grant per sender. Invoke
`UC_MEMORY_HUB_KEY=/path/to/key node scripts/memory-hub.mjs relay /absolute/project`
to drain a bounded batch. Run it on each sender, check receipts and repeat
after uncertain delivery. It uses the normal membership-checked Hub API,
checks ownership, reuses command IDs and verifies channel authors and
content. It never calls `acknowledgeImpact`. Follow the existing impact
workflow in the affected channel. The bridge mirrors locally originated
exchanges. A free-form message posted outside this pilot needs independent
assessment and cannot become an automatic receipt.

The optional importer needs a separate `importer` grant, approved
`importTypes` in `bindHub` and the `import` switch. As administrator,
`previewFeed` with `actor`, `audience`, `epoch`, `startAfter` and a
trusted observed `head`. Inspect the omissions and estimate. Pass those
same arguments and returned `preview` to `approveFeed`. Historical intake
requires `history`. The importer calls `leaseFeed` with this epoch,
start and `backfill` flag, then runs the bridge with `import`. It imports
only selected event metadata from a 100-event page by sequence. Renew the
lease after 60 seconds. A hole, changed source or rewind requires independent
reconciliation. It never borrows the impact cursor.

## Editions, verification and experimental feedback

The [registry tests](../../src/memory/test_service.py) provide the executable
c2 / i4 to c3 / i5 sequence. Enable `registry` and directed review, bind a
source tree and environment, and use distinct publisher, owner, host and
verifier credentials. Register `family` with `suite:"json-fields.v1"`,
then `stageEdition` with exact dependency editions, text, semantics and
test vectors. `proposeChange` allows advance contact. `publish` requires
the current serial and persists review obligations before returning. The
producer may publish before replies. `control` can withdraw an edition or
require a fix. `checkReferences` reconciles every intervening serial and
optionally compares the bytes of a watched local input.

`resolve` previews and `seal` freezes a transitive closure. `adopt` uses
the previous pointer generation and issues an attempt. `attestConsumption`
requires actual edition digests. `inspect`, `compare`, `manifest` and
`compatibility` preserve the distinction between availability, actual use
and evidence for a particular direction. `verifyOutput` checks actual JSON
output against the sealed vectors. `commitAcceptance` rechecks a short proof
against current local controls, attempt and output. The accepted receipt
is local. Governance and impact clearance need a trusted independent
verifier. This pilot does not commit an external release.

For a separate no-wiki experiment bind `task`, `run`, `tree`, `environment`,
`tool` and `validator:"scalar-v1"`. Use `report` for an observation or a
claim with subject, predicate, value, possible falsifier and exact supporting
ranges. `state` serves claims, entities, constraints, changes and unresolved
work. `neighbors` follows links. `investigate` recursively checks a claim's
evidence under node, depth and byte limits. It never calls a model. A
trusted witness's exact measurement has an independently assigned source
family. Two agreeing eligible families can verify a scalar. A challenge
or conflicting observation suspends influence, including through derived
claims. Withdrawal of the challenge does not revive the original claim.

The [feedback tests](../../src/memory/test_views.py) compare `suggest`
modes `raw`, `full` and `slot`, a corroboration threshold, explicit
references, owner bindings and an approved tool catalog. `assemble`,
`validateOffer` and `recordExposure` keep construction separate from
claimed delivery. Use a fresh validation before host dispatch. Automatic
steering is disabled in wiki-enabled projects. No tool executes as a
result of a suggestion. `dictionary` and `topics` offer a separate
frozen BM25 experiment using supplied measured module sizes and classified
resource editions. Changing the cut requires a new dictionary.
