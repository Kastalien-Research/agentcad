# Project memory pilot

Start with the [research specification](../research/project-memory/README.md).
This is a local, single-owner implementation for disposable projects. **A fresh
checkout collects nothing.** Ordinary setup and Hub enrollment create no memory
grant, watcher, importer or provider route. No existing chat is imported.

## Try it

Use a separate checkout with Node 22.21.1, pnpm 11, Git, and Python 3.11 or
newer with SQLite. The optional SQL subprocess uses Python's authorizer and
resource APIs. The standalone wiki distribution targets Node 24.

```sh
pnpm install --frozen-lockfile
pnpm build:wiki
pnpm build
node scripts/memory-handoff.mjs
node --import tsx scripts/memory-trial.mjs
```

The first example creates two Git worktrees and two agents. An unassigned
producer triggers metadata callbacks. An executor runs three actual checks and
retains two failures and a successful fix. The process exits without a close
event or handoff. A reader with access only to the shared log finds the
attempts via search, a relational join and exact reads. The run verifies
partial coverage and zero hits for a private control. Every call runs in a new
process. The second example seals an edition, binds and loads it, compares
raw and conditioned evidence and tools, then challenges the interpretation
and checks immediate fallback. Both examples remove their synthetic data.

Run this small reader example to keep an artificial trial temporarily.

```sh
memory="$PWD/scripts/memory.mjs"
trial="$(mktemp -d)"
node --import tsx scripts/memory-trial.mjs "$trial/demo"
(
  cd "$trial/demo/project" || exit 1
  ticket="$trial/demo/control/agent.json"
  node "$memory" call "$ticket" <<'JSON'
{"schema":"uc.memory/1","requestId":"sample","op":"search","params":{"terms":["invoice"]}}
JSON
  node "$memory" investigate "$ticket" <<'JSON'
{"terms":["invoice"],"depth":2,"reads":12,"bytes":262144}
JSON
)
```

The fixture directory contains a bearer ticket. Remove that temporary
directory when the trial is over. With this same working directory, an MCP
client can launch `node "$memory" mcp "$ticket"` for native tools or
`node "$memory" code "$ticket"` for Unicomplex Code Mode. The integration
test [exercises both transports](../../scripts/test-memory-clients.mjs).

## Trust and setup

The administrator runs `node scripts/memory.mjs COMMAND STORE [NAME]` with
one JSON object on stdin. Use an absent directory outside Git with a private
parent. The service creates an owner-only control directory. The administrator
must own the host process and guard the entire directory, including backups.
The examples use the same OS account to simulate distinct authorized clients.
Do not share that account or expose an arbitrary shell to an untrusted reader.
This is a trusted local launcher. It does not provide network identity, OS
process isolation, encrypted storage, or protection against theft of a ticket
or rollback of the control database together with its archives.

1. `init` takes `{"project":"invoice","features":[]}` and returns a fresh
   authority ID. Supply the actual enrollment UUID as project for wiki use.
   Each feature is explicit. `activate` replaces the entire feature list and
   invalidates old views. Available names are `contacts registry capture bodies
   import publish team sql state inject evidence tools topics`. The reminder
   defaults of 30 and 120 seconds are test settings. Override with
   `intervalMs` and `windowMs` at initialization.
2. `vault` accepts, for example,
   `{"alias":"private-a","owner":"a","policy":{"kinds":["opened","proposal","test_result","gap"],"bodies":["test_result"],"ttlMs":86400000,"quota":10485760,"model":false}}`.
   Omit owner for a project audience. One authorized audience has its own
   SQLite file, order, references, equality keys, FTS and graph. Each view
   reads one audience. Neither secrets nor denied events should be supplied
   to the broker. A defensive text filter withholds suspicious bodies. Binary
   needs an additional class allowlist named `binary` and a trusted classifier.
3. `issue STORE NAME` creates a fresh 0600 ticket and prints its path and
   revocation digest. Give it a real absolute `tree`, `host`, `native`
   session ID, optional `child`, `actor`, `role`, `rights` array, `expires`
   in Unix milliseconds and the target `audience` for history. Supply
   `task run snapshot environment` for a scoped experiment. The destination
   defaults to `local`. A model port needs both `destination:"model"` and
   model permission on the audience. Paths, session and child bindings come
   from the trusted launcher. Changing a request body cannot select an actor
   or another audience.
4. `approve` takes `from to kinds expires` to publish eligible independent
   events automatically. `release` takes `from to ref` for a one-off release.
   This pilot permits one project audience per private source. `team` and
   `publish` must both be enabled. The broker translates references, checks
   policy and writes both archives in one local rollback-journal transaction.
   Derived claims and linked evidence require independent admission in the
   destination. This pilot refuses partial sharing of those dependencies.
5. `revoke` takes `digest`. `withdraw` takes `alias ref`, invalidates dependent
   records and published copies, purges payloads and FTS entries, and leaves
   denial markers independent of the payload database. Revocation and cleanup
   remain available with all optional features off. Disable future capture
   separately. Already delivered information, backups and other controllers'
   contexts require separate handling.

| Trusted role | Permitted rights to grant |
| --- | --- |
| agent | contacts, registry, publish, seal, read, report |
| host | capture, consume, witness |
| executor | executor, consume |
| reader | read, export with export destination |
| importer | import with a bound workspace |
| verifier | verify |

Use the [handoff script](../../scripts/memory-handoff.mjs) for complete
administration inputs. Keep tickets, policy, classifiers, keys and raw
responses outside Git. `UC_MEMORY_SOURCE=1` loads the TypeScript source.
Otherwise the launcher uses a built copy where available.

## History, grounding and investigation

From the authorized worktree, run `node "$memory" observe "$ticket" codex`
or substitute `claude` for a single host callback on stdin. This is an
opt-in observer for a cooperating launcher. It checks session, child and cwd
and consumes selected metadata for session start/resume, proposals, returns,
errors, permission denial, Stop, compaction and session end. It never stores
callback prompts, raw tool arguments, stdout or assistant text. **Stop means
only that the callback fired.** It cannot establish the assistant text, an
answer, completion or a successful result. A return alone does not establish
an effect. Missing callbacks remain unknown. A failure writes a generic
diagnostic and leaves the host tool alone.

Run `capture TICKET` with `{"events":[...]}` for a cooperating trusted host,
executor or verifier. Each event needs its own stable `nonce` and `kind`.
Optional `native`, `pos`, `turn`, `step`, `action`, `call` and `links` bind
separate witnesses. Preserve the same action on proposal and result. Supply
`text` or canonical `base64` only for authorized classes. A gap may cover
several positions using `last`. Retry with the same nonce and bytes. A
changed payload conflicts. Unknown order requires resynchronization.
See [admission tests](../../src/memory/__tests__/history.test.ts).

For `stdio TICKET`, send one object per line, negotiating
`{"schema":"uc.memory/1","requestId":"start","op":"capabilities","params":{"major":1}}`
first. `call TICKET` negotiates for a single envelope. The same parameters
become `memory_OP({params:{...}})` or `tb.memory.OP({...})` in MCP. Include a
stable `requestId` inside MCP parameters for a mutation. Memory-enabled Code
Mode permits one mutation per call, keeps authorization outside the port, and
restricts variables to current evidence or selection handles. Normal Code
Mode keeps its existing behavior. Node's VM is unsuitable as an isolation
boundary for adversarial code.

| Operation | How to use it |
| --- | --- |
| sessions, coverage | Filter by host, actor, task, sid or run. Gaps and unfinished sessions stay visible. No complete roster is assumed. |
| turns | Supply sid, optional ordinal bounds lo and hi, and includeText. A proposal without a witnessed outcome remains incomplete. |
| search, select | Supply literal terms, optional kinds, sid, task, run, time bounds, limit and cursor. Selection creates a short-lived handle for another search or query. |
| describe, query | Inspect column names. Supply sql, bindings and optional sid or selection. Example `SELECT e.ref, e.kind FROM events AS e WHERE e.kind = ? LIMIT 10`. |
| read, export | Supply ref and optional lo, hi, encoding. Read half-open byte ranges of at most 65,536 bytes. Reassemble in base64 mode. Text mode refuses split scalars and graphemes, including invalid empty spans. Export needs its own right and destination. |
| neighbors, sources | Traverse typed links by ref or look up action evidence by module or resource, revision and relation. |
| report, ground, challenge | Submit attributed claims or corrections, resource declarations and doubts. These operations cannot impersonate an executor. |
| state, suggest, topics | Optional views and research rankings. Inspect capabilities for availability. |

SQL `events.text` includes at most 512 UTF-16 units and stops at a whole
grapheme. Truncation sets `fidelity` to `excerpt`. Use the returned reference
with `read` to inspect the full admitted bytes.

The query worker gets only permitted primitive rows. SQLite authorizes one
cold read-only SELECT, approved relations and functions, no attachments and
bounded instructions. Maxima include 2,000 input events, 4 MiB serialized
snapshot, 50 output rows, 16 KiB output, 100 ms profiled CPU and 500 ms wall
including Python startup. Oversized or late results fail whole. The worker
uses a 64 MiB address-space limit on Linux, SQLite heap controls and an audit
hook. **Use SQL only with trusted local test callers.** There is no certified
OS sandbox, no macOS address-space guarantee and no cross-process worker
pool. Under CPU contention a healthy query can exceed its deadline.
The broker reports `BUSY` for time or execution budget exhaustion,
`UNAVAILABLE` for a failed worker and `QUERY_REJECTED` for a disallowed
statement. Failed attempts release no rows and never retry automatically.

For grounding, a host proposal includes `action`, `fields.tool` and relative
`fields.targets`. The enrolled wiki resolves overlaps at observation time.
The agent reports `ground` under the same session and action with
`fields.proposal` and `fields.grounding`. Use `status` equal to `cited`,
`none` or `unknown`. A cited source specifies resource, property and
optionally revision, locator and target. Corrections name `supersedes`.
Missing declarations stay unreported. Incomplete or ambiguous mappings stay
unmapped. The `actions`, `action_sources` and `module_links` relations keep
declarations, outcomes and curated associations distinct. The optional topic
experiment takes caller-provided corpus sizes and tags, requires an explicit
coverage assertion and returns counts, share, document frequency and BM25.
Its output never gates delivery. Separately register durable references for
contact, avoiding disclosure of private citations.

## Directed requests and wiki delivery

Run `contacts` without an archive. The operator binds work with `assign`
using `problem owner modules lease prior`, where prior is initially zero.
Use `dependency` with `problem source basis` and optional `property edition
run`. Opened inputs trigger a possible match even when the field is uncertain.
`track` takes a regular file path, source and producer. `poll` samples bytes
and detects a changed file independently of Hub traffic. Equal samples
cannot rule out an intervening change. `reconcile` takes source, producer,
contiguous history and head for a source with its own immutable revisions.

Use `ask` with `problem generation modules body`, then `inbox` or
`channel` with the exchange ID, and `ack` with `exchange request` from the
target. A `reply` adds body and optionally a new question. Each direction
gets an independent request. `review` requires assignment generation,
verdict and evidence. Acknowledgment alone never disposes of a review.

For a long exchange, call `channel` with `{exchange}`. Collect `posts`,
`requests` and `pings` from each result. Pass `{exchange, cursor: result.next}`
until there is no next token. The optional initial `limit` is 1–50 rows
across all three lists, which can span separate pages. The broker also
limits serialized data to fit Code Mode. A very large request can point to
`bodyFromPost` for the same text by post ID. If `reasonsPaged` is true,
concatenate the decoded `reasons` lists across the traversal.

The cursor fixes which rows were present on the first read. Receipt and
delivery status are current when their row is read. A fresh traversal
includes later arrivals. Cursors live at most 60 seconds, require the same
ticket, exchange, limit and assignment, and survive client restarts. Start
again on `STALE_VIEW`. Paging never acknowledges a request.

Run `watch STORE` as a trusted foreground pump for a cooperating host.
It dispatches targeted NDJSON records at the next tick (100 ms), checks
assignments and grants before each send, retries failures, samples files
every 30 seconds and skips missed reminder slots on reconnect. Its stdout
is private to the routing host. Dispatch proves no client receipt. That host
must route to the correct session and collect real acknowledgments. When the
pump is stopped, requests are durable and reminders cannot be delivered.
The integration does not edit installed notification settings.

For the optional Hub mirror, `bind-hub` takes `workspace teamRun actors`
mapping authorized actors to existing durable Hub identities. Use actual
Hub problem IDs and a separate workspace identity for workspace notices.
`relay STORE http://127.0.0.1:1731/mcp/modern` checks routing, records the
material change and mirrors authorized posts to the affected channel. Retry
pending effects with the same IDs. Recipient readback and impact disposition
are separate. Use the [impact workflow](impact-handoff.md) for a live impact.
No automatic acknowledgment is sent. Hub import is a separate, metadata-only
private lease for a trusted importer bound to host `hub`, task equal to the
workspace and actor equal to the approved member. Call `begin-import TICKET`
with `workspace epoch after lease`, then `import-page TICKET ENDPOINT` with
the returned fence, epoch and workspace. No historical backfill runs by default.

On a disposable, enrolled, wiki-enabled project, `connect-wiki STORE` with
`{"trees":["/absolute/tree"]}` writes a distinct local marker beside the
project database. Bind each host, session and child with a current agent
contacts grant before editing. An unavailable binding holds governed changes.
New pending positions in an affected module require full current delivery,
including overlaps and globals. Concurrent attempts wait and newer requests
or replacements are checked again at release. Untrusted channel content is
separate. Reading never acknowledges. See the [direct-use test helper](../../scripts/check-contact.mjs)
and [integration test](../../scripts/test-memory-wiki.mjs). To detach, fence
writers and reconcile pending work first, then retire only the external
`.contacts.json` marker and restart the sessions.

## Editions and optional belief feedback

The [registry tests](../../src/memory/__tests__/contracts.test.ts) exercise
the complete exchange. Register a producer with `family` and `owner suite`.
A publisher stages exact bytes and pinned dependencies, previews affected
work, and publishes against the expected serial. A supplied opening is
attributed to the producer. Otherwise the workspace issues a notice.
Publication records obligations without waiting for replies. `followUp`
tracks actual producer initiation. The immutable manifest includes the
transitive closure, current assignment, snapshot and environment. Resolve,
seal using the returned digest, then adopt against the current generation.
A separately trusted host/executor loads and attests each consumed pin.
A new edition never substitutes itself into a running attempt.

Use `checkReferences` for changes since the pin, `compare` for directional
compatibility evidence and `withdrawEdition` for an unsafe edition. For a
local acceptance receipt, an independent verifier attests the suites, wiki
and impact checks. `commitAcceptance` rechecks current eligibility and exact
output bytes under the transaction lock. The verifier is trusted to actually
run external checks. This is no atomic deployment transaction with the Hub,
Git, a provider or a remote sink.

[Feedback tests](../../src/memory/__tests__/feedback.test.ts) exercise
working beliefs, repeated observations, corroboration, contradiction,
expiry, supersession and challenged dependencies. A trusted executor supplies
measurement families and validator labels. A direct observation or distinct
matching origins can establish a verified constraint. Repetitions cannot.
A retained veto survives expiry of a disproof. `state` exposes claims,
constraints, entities, changes and unresolved work. Rebuilds use admitted
typed edges and current eligibility. The MCP resource view is revisable.

`suggest` takes `terms version arm` and optional `choice binding ref tool`.
The `control`, `one` and `full` arms compare ordinary retrieval with one-slot
and full treatment. The catalog and experiment switches belong to the
operator. An explicit choice of evidence or tool wins. Conditioning requires
a matching loaded run and is conservatively disabled in configured wiki
projects. Inspect the raw, displaced and counterevidence lists. For a
cooperating host the `offer TICKET` input is `epoch selection` where selection
contains these suggestion parameters. `witness TICKET` takes handle, epoch,
digest and stage. Separate host attestations distinguish approved, included,
submitted and unknown. No automatic injection or provider call is installed.
A callback, returned card or resource read supplies no evidence of use by a
model. Investigation is a bounded programmatic traversal, with no delegation
to external models.

## Recovery and acceptance boundary

Use `status STORE` with alias to inspect aggregate local usage and the 80%
quota signal. `rebuild` with alias verifies current state, foreign keys,
digests and fences, then regenerates search. Adding `rotate:true` retires
old handles and writers. A stale restored archive is refused. Preserve the
separate current authority. If it is missing or stale, stop serving the
affected archive and start a fresh authorized incarnation only after
independent reconciliation. This version has no distributed recovery,
encrypted backup handling or automatic migration of old stores.

The [internal wiki package](../../packages/decision-wiki/UPSTREAM.md) keeps
the original pin for comparison and uses one writer lock per ledger across
CLI and bundled writes. A dead process can leave `.writer.lock`. Fence all
writers, inspect index, records and pages, and only then retire an abandoned
empty lock directory and regenerate if needed. Never run a pinned writer
concurrently with this candidate.

```sh
pnpm test:wiki
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=2
pnpm check:cycles
pnpm check:event-types
pnpm build
# Standalone distribution with Node 24
node --test packages/decision-wiki/test/*.test.ts
```

CI runs the disposable cross-process probes under `test:wiki`. For release,
the [evaluation plan](../research/project-memory/evaluation.md) still needs
signed-in, independent two-client handoffs, real reminder routing,
unprompted producer behavior, larger scale and recovery trials, approved
classification policy, isolation review and separate authorization for any
model-quality experiments. No gateway, production enrollment, organizational
promotion policy or production quality claim is included.
