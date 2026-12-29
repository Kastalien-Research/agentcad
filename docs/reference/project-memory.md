# Project memory pilot

An authorized successor can inspect prior attempts after the worker has left.
A separate registry tracks which edition an assignment actually used, who
should hear about a change, and which agent needs to reread the Decision Wiki.
Either service can run alone. Standard setup installs no memory profile and
starts no archive, watcher, model gateway or ranking service.

This implements the [project memory proposal](../research/project-memory/README.md)
for a single trusted local installation. It has no migration or production
enablement step. Use a disposable checkout and separate client profiles.

## Try a handoff without a handoff message

Run in this checkout on macOS or Linux. Use Node 22.21 or 24, the pinned pnpm,
and Python 3.13 with SQLite 3.42 or newer, JSON functions and FTS5 secure delete.
Use Node 24 for the standalone TypeScript CLI and package tests.

```sh
pnpm install --frozen-lockfile
pnpm memory:demo
```

[The exercise](../../project_memory/demo.py) creates an owner-only temporary
directory, writes a fictional invoice, runs an unassigned worker in a child
process and stops the broker. A different reader connects after restart. It
enumerates sessions, searches for conversion attempts, opens the original
turns and exact bytes, and counts witnessed outcomes with SQL. Expect two
failures, one success at scale 100 and zero matches for the private control.
The worker publishes eligible records under a standing grant. The exercise
uses a cooperating host fixture and real file calculations. It needs no Hub,
client installation, model credentials or external service.

## Start a private service

The commands below demonstrate a metadata-only session with no task, wiki,
Hub, model or publication permission. Run them from this checkout. Keep the
state path short for Unix sockets. Replace the example session ID and host
with the exact session observed by a trusted launcher when using a client.

```sh
pnpm build:wiki
LAB="$(mktemp -d /tmp/uc-pilot.XXXXXX)"
TREE="$LAB/project"
STATE="$LAB/owner"
mkdir "$TREE"
python3 -m project_memory init "$STATE" "$TREE" <<'JSON'
{"enabled":["capture","observe","sql"]}
JSON
EXPIRY="$(python3 -c 'import time; print(int(time.time()*1000)+3600000)')"
python3 -m project_memory grant "$STATE" "$STATE/observer.json" <<JSON
{"principal":"worker","host":"codex","session":"trial","worktree":"$TREE",
 "roles":["reader","observer"],"expires":$EXPIRY,
 "classes":["start","resume","reset","proposal","attempt","return","stop","end"]}
JSON
python3 -m project_memory serve "$STATE" &
BROKER=$!
```

After the broker prints `ready`, the same shell can exercise one callback.

```sh
PROFILE="$STATE/observer.json"
UNICOMPLEX_OBSERVER_PROFILE="$PROFILE" node plugins/unicomplex-impact/memory-observer.mjs codex <<JSON
{"cwd":"$TREE","hook_event_name":"PreToolUse","session_id":"trial",
 "turn_id":"example","tool_use_id":"try-1","tool_name":"Bash"}
JSON
python3 -m project_memory call "$PROFILE" sessions </dev/null
python3 -m project_memory call "$PROFILE" actions </dev/null
python3 -m project_memory call "$PROFILE" query <<'JSON'
{"sql":"SELECT kind,provenance,fidelity,ordinal,text FROM events ORDER BY ordinal"}
JSON
kill "$BROKER"
```

Expect a partial stream and an action with unknown result, unreported
grounding and no stored command. The state remains in `$LAB` for inspection.
Stop the process before disposing of the directory.

### Native callbacks

Run `node scripts/memory-hooks.mjs codex` or `node scripts/memory-hooks.mjs claude`.
The command prints a separate example hook configuration with absolute paths.
It does not edit a client configuration. In an isolated test profile, append
each desired callback to the matching event list, preserving every existing
wiki entry. Review the commands and hook trust. Set
`UNICOMPLEX_OBSERVER_PROFILE` only in the corresponding observer's environment.
Use an owner-controlled launcher to bind the real session before enabling it.
An absent grant at startup leaves that interval unknown. Bind a child with its
own grant and native `child` ID. A parent grant cannot accept its callbacks.
The observer writes no hook output or permission decision. An unavailable
observer reports incomplete coverage on stderr and exits without blocking an edit.

| Callback | Recorded observation | Remaining uncertainty |
| --- | --- | --- |
| SessionStart | Startup, resume or reset if the source says so | Earlier unobserved history |
| PreToolUse | Proposal and coarse category. Retain separate nested calls. | Dispatch, denial and effect |
| PostToolUse, PostToolUseFailure, PostToolBatch | Return boundary for observed call IDs | Executor outcome, body and model consumption |
| PreModelRequest, PostCompact | Attempt or epoch reset | Submitted bytes, surviving context |
| Stop, SessionEnd | Stop and end are distinct | Missing end never proves the stream closed |

Session and call keys come from the host. The observer groups Codex events
by `turn_id` and retains an opaque parent call link when supplied.
Claude Code's `prompt_id` is labelled separately. Absent group IDs yield
individual observations in broker arrival order. Repeated native phase and call
keys deduplicate. A callback without a stable native key cannot prove reuse.
Raw prompts, transcripts, tool names outside the category map, arguments,
responses and file paths never enter this adapter's request. It rejects
callbacks larger than 4 MiB. A missing callback may be undetectable.

In signed-out disposable profiles on a scripted loopback provider, a direct
run matched 16 selected callbacks per client to SQL, with 11 Codex 0.180.0
and 10 Claude Code 2.1.358 proposals. No proposal claimed execution. That run
covered SessionStart, PreToolUse, PostToolUse and Stop plus Claude SessionEnd.
Other optional callbacks need separate qualification. The tests create
independent synthetic payloads.

### Owner policy and authority

The [owner commands](../../project_memory/__main__.py) read one JSON object
from stdin. `init DIR TREE` creates a new directory outside Git. `policy DIR`
replaces the entire policy and invalidates cursors. `grant DIR DIR/name.json`
writes a private profile once. `revoke DIR` accepts `{"grant":"…"}` using the
grant ID printed at creation. The profile itself contains a bearer secret.
Keep it outside repositories, model inputs and diagnostics. `expires` is epoch
milliseconds. A fresh ingress grant fences the previous writer for that source
and role.

Enrollment anchors the canonical Git common directory and its file identity,
plus an existing project marker when present. Linked worktrees can receive
separate explicit bindings. Each grant checks the exact worktree and directory
identity. For a plain folder that folder is the project. A moved or replaced
checkout requires reauthorization. Use distinct `principal` values for actors
whose private histories or addressed conversations must be separate. A
principal can span sessions. Never derive one from a display name.

| Owner choice | Required permission |
| --- | --- |
| Capture a class | Enable `capture`, authorize the class in `classes` and issue an observer or executor role. Native ingress also requires `observe`. |
| Retain a body or structured declaration | Enable `bodies` and list the approved classes in the grant's `bodies`. The cooperating host must render an approved representation. Filtering alone cannot establish safety. Binary evidence requires the separate `binary` role. |
| Read private data | Give the actor `reader`. SQL additionally requires `sql`. |
| Publish at admission | Enable `publish` and put approved classes in `standing`. Manual `release` requires `custodian`, matching class approval and the original stream. |
| Read project copies | Enable `team` and grant `projectRead: true`. Use `--project` on a read. Readers only get the destination handles. |
| Report or correct evidence | Give `agent` and approve the relevant declaration classes. No executor powers follow. |
| Use an MCP client | Enable `model` and issue `destination: "model"`. This requires a separate approval for the destination. Trusted roles are rejected on model profiles. |
| Track contracts | Enable `coordination` with explicit `intervalMs` and `windowMs`. Use `participant`, `publisher`, `coordinator`, `executor` and `verifier` with separate responsibilities. |
| Pilot retention controls | Set `retentionMs`, `bytes` and `events`. Defaults are 30 days, 64 MiB of body bytes and 100,000 admitted events per audience. |

All switches are off with an empty policy. Stopping collection does not
withdraw earlier evidence. Revoke a grant to stop that reader or use
`withdraw` to invalidate a record and its dependents. A token cannot recall
bytes someone has already seen. The owner and the local OS account are trusted.
The service does **not** protect one shell from another with the same OS access.
For multi-user production use, isolate credentials, administration and
execution under separate principals at the OS or service boundary.

## Evidence and queries

Run `python3 -m project_memory call PROFILE OP --request-id ID` with a JSON
object on stdin. Add `--project` to select the approved project view. Use a
new stable request ID for each mutation. Repeat the same ID and payload after
a lost response. The response includes `schema` and `requestId`. Inspection
operations list only what the current token may see.

| Operation | Example input or behavior |
| --- | --- |
| `capabilities`, `describe` | Use `{}` for the authorized operations and logical SQL tables. |
| `sessions`, `coverage` | `{"limit":8}` lists streams and known gaps. Unassigned work has no task. Unknown roster and open intervals prevent absence claims. |
| `search`, `select` | `{"terms":["invoice","conversion"],"kinds":["test_result"]}` performs quoted FTS5 search. A selection freezes the matching refs. |
| `turns` | `{"session":"SESSION_REF","from":1,"to":4,"verbatim":true}` includes bounded approved bytes and incomplete calls. |
| `read` | `{"ref":"EVENT_REF","lo":0,"hi":8,"encoding":"text"}` verifies chunks and digests. Ranges are half-open UTF-8 byte offsets. Base64 is the default. |
| `query` | `{"sql":"SELECT kind, count(*) AS n FROM events WHERE provenance=? GROUP BY kind","bindings":["executor"]}` permits one bounded SELECT. Optionally supply `session` or `selection`. |
| `neighbors` | `{"ref":"EVENT_REF","direction":"reverse","depth":2}` follows typed relations. |
| `actions`, `sources` | `{}` lists proposed actions or source links. Filter links by `module`, `resource`, `relation`, `revision` or `action`. |
| `ground` | `{"action":"ACTION_REF","grounding":{"status":"cited","sources":[{"resource":"pricing/terms","revision":"c2","property":"amount in cents"}]}}`. A correction names the prior declaration in `supersedes`. |
| `investigate` | Uses the search filter for a bounded programmatic sample of exact ranges, with coverage and open questions. No autonomous child or model calls. |

For `turns`, `from` and `to` count distinct turns from one, including both
bounds. Turns appear in the order of their first admitted events. A page
includes every member of each selected turn, even if other turns intervene.
The first and last ordinals count admitted events in the session. A call can
have a recorded outcome in a different turn at the same snapshot.

Each page allows up to 50 turns and 2,000 member events. A larger page
returns `LIMIT`. Narrow the range or lower `limit`. A single oversized turn
cannot be split, but later turns remain individually addressable. With
`verbatim` enabled, members share a 256 KiB page allowance, up to 64 KiB
each. A body that exceeds either allowance gets `omitted` and the turn is
`partial`. Use `read` for its exact bytes. Follow `next` by supplying it as
`cursor` with the original parameters. Later appends stay outside the snapshot.

For `encoding: "text"`, both offsets must fall between complete Unicode
graphemes, even when `lo` equals `hi`. A cut inside a UTF-8 scalar, a base
and its combining mark, a joined emoji or a CRLF pair fails with
`BYTE_BOUNDARY` and no text. No byte offset is rounded. For example, the
decomposed string `e\u0301` occupies three bytes. Use `[0,3)` to open the
character or read arbitrary individual bytes in base64. Adjacent base64
pages can cross a character at the 64 KiB limit and reconstruct the exact
representation. The broker never normalizes the stored bytes.

The broker uses Node's local ICU `Intl.Segmenter` on complete, authenticated
event bytes for complex boundaries. Keep the same Node and ICU version for
reproducible Unicode rules. A missing segmenter prevents an ambiguous text
read. Search and SQL trim their display previews to whole graphemes within
the preview budget. A cluster longer than the budget may yield an empty
preview. Use the exact handle to recover its bytes.

A [cooperating host](../../project_memory/host.py) records a declaration with a
proposal before dispatch. Its independent executor records a check and the
selected representation of the result. Grounding can be `cited`, `unknown` or
`none`. Missing fields stay unreported. A resource opened in the same turn
never becomes a citation by inference. The linked [module resolver](../../scripts/memory-map.mjs)
uses the wiki configuration, snapshot and editing worktree. Unmapped paths
survive as unknown, multiple matches survive separately, and a correction
invalidates older links. A native call with only metadata has no target map.
Use a cooperating host with approved relative `targets` and a source `target`
for ambiguous changes. A curation or browse remains a distinct relation.

The broker stores one SQLite file per actor and a different file for the
project audience. Project publication reissues handles and translates edges
inside the same transaction. A missing support closure fails the write.
Attached rollback journals keep the owner watermark, vaults and local
publication consistent on one volume. A private record cannot affect the
project BM25 corpus or a project page. An opaque cursor expires after at most
60 seconds and is tied to its reader, query, audience, retention and policy.
Replay a page with the same filter, limit and returned `cursor`. A restart
invalidates that process's cursors. Exact citations survive normal restarts.

[The SQL worker](../../project_memory/query_worker.py) receives copies of
public rows over pipes with a clean environment, temporary working directory,
restricted SQLite authorizer, fixed function list and resource limits. Maximum
input is 2,000 events or 4 MiB. Results are limited to 50 rows or 16 KiB.
Pass strings as bindings. When supplied, `bindings` must be an array of at
most 32 integers, strings or nulls. Both the broker and the worker validate it.
A rejected aggregate has no partial result. An individual
event preview in SQL can be shortened. Use `read` for exact evidence up to 64 KiB
per request. The 500 ms parent deadline and 100 ms CPU progress check return
`BUSY`. The instruction budget returns `LIMIT`. A disallowed statement returns
`QUERY_REJECTED` and an unexpected worker failure returns `UNAVAILABLE`.
The broker discards partial output and never retries the query. Structured
reads remain available. The process address-space limit applies on Linux. This is a cooperative
pilot without a separate OS sandbox for untrusted users.

### Loss, recovery and withdrawal

- `checkReceipt` takes the original `requestId`. A reused key with changed
  accepted content fails. An unaccounted position requires resynchronization.
  `gap` records a bounded missing interval. Enable `pending` and approve the
  `gap` class on cooperating host profiles to keep at most 4,096 opaque pending
  receipt locators in the independent control file for at most 24 hours.
  A disconnected host stores no pending body. After reconnect, call
  `reconcile` on each issuing profile until `morePossible` is false. An existing
  receipt wins. A missing observation produces a gap. Checkpoints cannot
  account for a hook that never ran.
- A custodian can `suppress` a future `kind` and `sourceKey`, `withdraw` a `ref`,
  `sweep` expired records or `rebuild` FTS. Retention applies before lookup
  and release. Withdrawal removes payloads and linked derivatives, disables
  replay and invalidates affected cuts, including local project copies.
  Prior human exposure and physical media erasure remain unverified.
- A missing or older vault with a different watermark returns `FENCED`.
  Quarantine the directory. Never restore the control file from the same
  stale copy. This pilot supports process restart and index reconstruction.
  It provides no recovery from loss of the independent authority, automatic
  media restore, multi-machine replication or alias migration.

### MCP and Code Mode

Build with `pnpm build:wiki`. Launch `node /absolute/path/to/plugins/unicomplex-impact/memory.mjs`
as an independent stdio server in the authorized project, passing
`UNICOMPLEX_MEMORY_PROFILE` through the trusted launcher. This server requires
an enabled model destination. Use a separate profile for each session or
child. No management endpoints, bridge tokens or raw SQL connection are
part of the agent interface.

Native tools use names such as `memory_search` with arguments
`{"params":{"terms":["invoice"]},"audience":"project"}`. Discover the same
capabilities through `thoughtbox_search` with `async () => catalog.operations.memory`.
An example for `thoughtbox_execute` follows.

```js
async () => {
  const page = await tb.memory.search({ audience: "project", terms: ["invoice"] })
  const hit = page.items[0]
  if (!hit) return page.coverage
  const [lo, hi] = hit.range
  await tb.vars.set("sample", { ref: hit.ref, range: hit.range, audience: "project" })
  return tb.memory.read({ audience: "project", ref: hit.ref, lo, hi, encoding: "text" })
}
```

Each invocation permits at most 20 calls and one mutation with a caller-provided
`requestId`. Variables accept exact handles only. The private server deliberately
has no Hub runtime in its execution context. This path is stateful and local.
A remote stateless deployment has not been qualified.

## Contracts and reachability

A coordination-only policy can use
`{"enabled":["coordination"],"intervalMs":30000,"windowMs":120000}`.
These times illustrate a test clock. They do not define production cadence.

| Actor | Action |
| --- | --- |
| Coordinator | `family` takes the stable ID, `owner`, `suite` and optionally a grant-allowlisted `file` to sample. `assign` binds `work`, `owner`, `modules`, affected `channel`, previous `generation` and absolute `lease`. |
| Consumer | `xref` names `work`, `family`, `property`, a relation and optionally edition, run, evidence or downstream family. An observer can report an opening. Only an executor can establish consumption. |
| Producer | `stageEdition` takes an immutable `edition`, `family`, `artifact` or `base64`, `semantics`, `vectors` and exact `dependencies`. Inspect possible and confirmed stakeholders with `previewImpact`. |
| Producer | `propose` takes `edition`, expected `serial`, `properties`, `summary` and `opening`. `publish` with matching fields and the returned `proposal` reuses the question and signed timing. `cancelProposal` ends abandoned reviews. Publication can instead occur immediately with or without an opening. |
| Both | Read `contacts`, `inbox` and `channel`. `send` accepts an `exchange` and `message`. Name a `reply` request ID to answer it. Set `question: true` for a new schedule. A consumer asking the producer can name its affected `modules`. |
| Recipient | `acknowledge` takes one `request`. It stops that reminder without declaring agreement or validating an artifact. A reply may state `not_applicable`, `stay_pinned`, `accepted`, `disputed` or `follow_up`. Both participants can `confirm` the same terms. A coordinator can give a ruling. |
| Reconciler | Poll `checkReferences` by `work`. It keeps loaded, checked and reviewed positions separate. `probe` detects sampled file drift. A publisher can `signal` a correction or issue `withdrawEdition` or `requireFix`. |

`python3 -m project_memory watch PROFILE` streams immediate notices and the
latest due reminder to a trusted terminal. It consumes dispatch slots without
acknowledging the request. Run it while connected for interrupts. Reconnecting
coalesces missed slots. The durable inbox remains available after timeout and
after restart. A stored message alone says nothing about live delivery. An
automatic notice has a workspace author and never counts as producer contact.
Assignment generations fence old replies. `transferProducer` lets a coordinator
assign unresolved questions back to an authorized successor.

`resolve` and `seal` accept roots specified by exact edition or observed family
serial. Sealing records the dependency closure. `adopt` needs the prior active
generation. `restart` requires the matching digest and attempt. A cooperating
executor calls `attestConsumption` with exact observed digests and run identity.
A separate verifier calls `verifyOutput` with the load, an allowlisted artifact
and digest, target, suite, governance and impact receipts. A coordinator
rechecks the proof, assignment, generation and actual file at `commitAcceptance`.
The host owns suite execution and receipt integrity. Acceptance never merges
Git or resolves a Hub impact. See [the full runnable sequence and negative controls](../../tests/project_memory/test_registry.py).


### Hub bridge

The [host bridge](../../plugins/unicomplex-impact/memory-bridge.mjs) uses the
existing public Hub operations. For a disposable local celld workspace, set
the policy's `workspace` and `bridge` Hub agent ID. Bind each trusted bridge
profile to a distinct local principal, its `hubAgent` and optional `teamRun`.
Assign the recipient's actual Hub problem as `channel`. An explicit
`queueIntent` with `replace: true` authorizes replacing that actor's live Hub
intent. Use only on a dedicated trial task.

From the corresponding project directory, invoke the following with
`UNICOMPLEX_BRIDGE_PROFILE` pointing at the local bridge profile.

```sh
node /absolute/path/to/plugins/unicomplex-impact/memory-bridge.mjs drain http://127.0.0.1:1731/mcp/modern
```

Drain as each participant and the dedicated workspace sender on wake and
reconnect. A pass processes up to 32 jobs. The bridge verifies recipient
assignment, channel readback, change events and real impact IDs. Lost replies
retry the same IDs. An unavailable route retains unresolved work. Inspect
`routeStatus`. Even successful remote storage is distinct from a reply. Send
answers through the project conversation so they are reflected in both places.
Arbitrary Hub-only messages are not imported into these request schedules.
Use the existing Hub workflow for impact disposition.

Optional `journal` mode replaces `drain` in that command and reads one page
through `readWorkspaceEvents`. Authorize this only when the importer may see
the underlying feed. Require `capture`, `journal`, explicit policy `startAfter`
and `sourceEpoch`, an `importer` grant and class `journal`. The bridge strips
message contents and admits event metadata only. An unknown source head stays
open. A hole, rewind, changed replay or old importer fence stops that page.
The [integration test](../../scripts/test-memory.mjs) runs the repository's
routed handler and WorkspaceCell against local SQLite with a simulated
transport. It deliberately loses a reply and checks the real Hub reducer state.

## Scoped wiki check

Build the plugin in a separate worktree. Use fresh client profiles and an
already prepared disposable project with its own version 1 wiki and isolated
Unicomplex enrollment. In the pilot checkout, choose a new nonexistent
directory for `STATE`, set `TREE` to that project and `SESSION` to the native
session ID. Pick a module actually governing the edit. Replace `codex` with
`claude` as needed. This helper creates fixture profiles only.

```sh
python3 -m project_memory.wiki_trial init "$STATE" "$TREE" codex "$SESSION" service
python3 -m project_memory serve "$STATE"
```

Bind `UNICOMPLEX_COORDINATION=$STATE/consumer.json` in the disposable wiki
hooks. After the first allowed edit, run the following in another terminal.

```sh
REQUEST="$(python3 -m project_memory.wiki_trial open "$STATE" 'Does the amount still represent cents?')"
python3 -m project_memory.wiki_trial list "$STATE"
```

Try another governed edit or deletion. Inspect both the actual client inputs
and the files. The next attempt holds for complete delivery of all current
records, including globals and every overlapping module. Channel text is
quoted separately as untrusted data. Delivery advances the covered message
positions only at the final host boundary. A newer request during delivery
requires a fresh read. A pending request already covered permits the next
change without acknowledgment. Check the inbox again, then run
`python3 -m project_memory.wiki_trial ack "$STATE" "$REQUEST"`. Acknowledgment
before the next edit removes that trigger. It cannot finish an outstanding
wiki delivery. An unavailable configured coordination profile holds a change.

The [wiki contract](decision-wiki.md) still applies. One isolated native
exercise per client used two parallel attempted writes, a long rationale, a
replacement, a scoped reread, explicit acknowledgment and a deletion. The
scripted provider allowed inspection of ordering, inputs and saved records.
No claim about model judgment follows.

### Standalone distribution

The [shared engine](../../packages/decision-wiki/src/v1.ts) is based on the
MIT [321c669 source](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
The upstream pin remains a comparison and rollback reference. The package
retains the CLI, plugin metadata, commands, tests and decision records.
`pnpm test:wiki:package` uses Node 24 to pack and extract it outside the
checkout, run its CLI without a Hub, and compare the exact held content with
the pin. Extract the standalone tarball outside `node_modules` for native
TypeScript execution. Use `bin/decision-wiki -C "$TREE" lint --strict` from
that extracted package. The Unicomplex bundle targets Node 22.

A shared writer lock in the effective decisions directory serializes both
writers. Staging a complete file and creating an exclusive hard link prevents
readers seeing a half-written decision. This requires a local filesystem with
hard-link support and atomic rename. After an abnormal writer exit, inspect
the ledger, verify there is no live writer and inspect `.writer.lock` before
retrying. Never enable a second set of delivery hooks. To roll back, remove
the opt-in profiles and restore the prior plugin bundle from the pinned
baseline. Preserve the existing Markdown files, config, index and manual
introductions. A fresh session avoids carrying stale coverage across versions.

## Optional experiments

Enable `derive` for graph and state reads. Use `report` with kind `claim`, a
fact containing `subject`, `predicate` and `value`, the discriminating `check`,
up to three `terms` and optional `evidence` references. A `challenge` identifies
the claim and reason. Distinct matching executor origin families support a
verified claim under the trial rule. Copies do not multiply roots. Challenges,
incompatible measurements and lost support disable affected guidance. The
veto survives expiry of a challenge. Claims stay outside the contract registry.

The dynamic `ucmem://local/PROJECT/task/SECTION` resource serves `claims`,
`entities`, `constraints`, `unresolved` or `changes`. A host can request a
conservative 512-byte `assemble` offer for a clear gate only when `inject`
and `derive` are enabled. `recordExposure` needs the independently authorized
host role, `observe`, the current packet and epoch. No native automatic
inclusion, submission or understanding is inferred.

`suggest` defaults to raw search. A matching assignment, run, snapshot,
environment, tool version, live manifest and executor load constrain steering.
Enable `evidence` and `tools` independently, with the authorized tool catalog
and revision for tool cards. Compare `raw`, `single` and `full` treatments.
Use `policy: "verified"` to exclude provisional leads. A retained candidate
cannot authorize execution. `moduleRank` needs a supplied snapshot census,
resource tags and complete reported grounding. These are optional experiments,
with no calibrated defaults or benchmark claims. See
[belief tests](../../tests/project_memory/test_beliefs.py) and
[grounding tests](../../tests/project_memory/test_grounding.py).

## Verification and limits

```sh
# Node 22.21.1
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
pnpm test:wiki

# Node 24.15.0 and Python 3.13
pnpm test:wiki:package
pnpm test:memory
pnpm memory:demo
```

| Evaluation area | Evidence in this checkout | Still unqualified |
| --- | --- | --- |
| Capture and authority | Native callback fixtures, role fencing, denial, outage, expiry and partial coverage | Exhaustive host events, latency goals, hostile local processes |
| Local recovery and team sharing | Broker restart, distinct handles, cross-process SQL and exact bytes, withdrawal, stale vault rejection | Offline replicas, full media restore, protected backup custody |
| Registry and reachability | Publication before reply, prior contact, missed report probe, timed reminders, transfers, conflict, output drift and lost Hub response | Reliability of an always-running wake bridge, unobserved edits between polls, independent suite infrastructure |
| Grounding and wiki | Bidirectional pointers, old citation suppression, overlapping scopes, dual client holds, package parity | Signed-in model behavior and automatic installation upgrades |
| Feedback and investigation | Graph replay, origin folding, contradiction, independent ranking lanes, programmatic evidence samples | Treatment efficacy, automatic model delivery, delegated investigations, provider gateway |

No production gate is cleared by these tests. The pilot is synchronous and
single-owner. Some views require narrowing large cuts. No model benchmark,
paid call, live enrollment, deployment, scheduled job or automatic promotion
is part of the exercise.
