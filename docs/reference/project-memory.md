# Project memory and change reviews

For native Claude Code and Codex logs, start with the
[automatic project event log](project-history.md). It is available in
enrolled projects through the local `unicomplex-history` server.

This page covers a separate opt-in [project memory pilot](../research/project-memory/README.md)
for credentialed publication, withdrawal and change reviews. Its SQLite
authority and short-lived grants control only the pilot's projections.
Withdrawal there does not remove an original native event.

## Start with a fresh reader

From a disposable checkout with Node 22.21.1 and pnpm, run the following.

```sh
pnpm install --frozen-lockfile
pnpm build:wiki
pnpm demo:memory
```

[The demo](../../scripts/project-memory-demo.mjs) creates a temporary Git
repository and a linked worktree. Three fresh executor processes run checks.
A standing grant publishes approved events without a task, a conversation or
a handoff. A different identity in the other worktree inspects the journal
through stdio, an MCP client and Code Mode. The script asserts all of these
conditions before cleaning up.

- The reader sees two failures, one success and the exact approved output.
  It can follow the cited source. An intentional gap makes coverage partial.
- A private result never enters project search. The project reader cannot
  open the private address. Withdrawal invalidates a previously readable
  address even through an existing MCP connection.
- Two more identities have coordination permissions and no archive grant.
  A document-open callback establishes a possible dependency. After publication
  the workspace sends a notice. The producer contacts the consumer, who asks
  a return question. A reply ends each reminder schedule. The review stays open.

This is a deterministic check of the mechanics. It does not measure whether
agents notice the issue unaided or whether lookup improves their decisions.

## Local authority and credentials

A trusted launcher owns the authority and the credential files. Keep both
outside project roots and away from untrusted tools. The following commands
use invented data in a new directory. Run them from this checkout. The same
commands are available as `pnpm memory` subcommands.

```sh
sample=$(mktemp -d)
tree="$sample/example"
store="$sample/authority"
mkdir "$tree"
node --import tsx src/memory/cli.ts init "$store" "$tree"
expires=$(node -e 'process.stdout.write(String(Date.now()+600000))')
grant=$(node --import tsx src/memory/cli.ts grant "$store" "$tree" <<EOF
{"actor":"investigator","host":"codex","session":"example-session","epoch":"ctx1","destination":"service","expires":$expires,"permissions":["capture","read","sql"],"classes":["open","stop","close","proposal","return"]}
EOF
)
credential=$(node -p 'JSON.parse(process.argv[1]).file' "$grant")
key=$(node -p 'JSON.parse(process.argv[1]).key' "$grant")
```

Feed one callback from an unassigned session. The observer writes no hook
decision to stdout. Separate processes can immediately inspect the record.

```sh
node --import tsx src/memory/cli.ts observe "$credential" <<EOF
{"cwd":"$tree","session_id":"example-session","hook_event_name":"PreToolUse","turn_id":"t1","tool_name":"Bash","tool_use_id":"try1"}
EOF
node --import tsx src/memory/cli.ts agent "$credential" "$tree" <<'EOF'
{"schema":"uc.memory/1","requestId":"hello","op":"capabilities"}
{"schema":"uc.memory/1","requestId":"one","op":"sessions"}
{"schema":"uc.memory/1","requestId":"two","op":"coverage"}
{"schema":"uc.memory/1","requestId":"three","op":"query","params":{"sql":"SELECT action_ref, grounding_status, result FROM actions LIMIT 10"}}
EOF
node --import tsx src/memory/cli.ts revoke "$store" "$key"
```

Expect `try1` with `unreported` grounding and an `unknown` outcome.
Revocation denies further calls under that credential. It does not erase
already admitted records. Delete the throwaway directory when finished.

The authority creates a private directory, a control database, an archive
per private actor and a separate archive for project releases. Credentials
have owner-only file modes. Every operation rechecks the credential,
expiry, canonical project location, Git common directory and enrollment
marker when present, and the worktree's identity. Grant each linked worktree
separately. Moving a project, replacing a worktree or changing enrollment
can require a fresh binding. No clone or legacy enrollment attaches by itself.
Never restore an old control database alongside an archive.

The [grant schema](../../src/memory/core.ts) specifies a session, optional
child, actor, host, context epoch, destination, optional task and run, and
independent permissions. The local operator supplies these out of band.
Host options are `claude`, `codex`, `executor`, `operator` and `hub`.
Time values are UTC milliseconds. Destinations are `owner`, `service` or
`model`. A service token should stay with the launcher. Give an MCP server
its own model-destination token and expose only its stdio to the client.

| Capability | Required grant |
| --- | --- |
| Metadata intake | `capture` and an explicit event list in `classes` |
| Plain approved body | `body` in addition to that class. Binary also needs executor and `binary` |
| Automatic release | `standing` and that class in `shared`. `private:true` opts an event out |
| Explicit release or withdrawal | `share` for `publishEvent`, `erase` for `withdraw`, `suppress` and expiry cleanup |
| History | `read`, plus `team` for the project audience and `sql` for queries |
| Explicit assertions | `report` and `body` with `report`, `ground` or `challenge` in `classes`. Project assertions additionally require `team` and `share` |
| Coordination | `coordinate` for review, inbox and contract access. Assignment, publishing, sealing, attestation, verification, release and routing each have separate grants |
| Experiments | `state`, `packet`, `rank`, `tools`, `exposure` and `curate` are independent |

These are process capabilities within one trusted operating-system account.
A process with direct access to that account's files can bypass the broker.
Use an isolated trusted launcher and approved expendable inputs. Do not expose
the authority directory or credential contents to agents. This pilot has no
multi-device policy service, tenant isolation, encrypted spool or replication.

## Capture and evidence

Use `observe FILE` as a **separate observer** on a consenting host. The host
supplies one callback on stdin with the actual `cwd` and `session_id`.
Each child requires its own `agent_id` binding. Limit the grant to the
observations the host and project allow. Do not configure a second wiki
delivery handler. No setup script installs the observer.

- `SessionStart`, `PostCompact`, `Stop` and `SessionEnd` record the observed
  lifecycle. A stopped turn leaves the session open. Resume, clear and compact
  events can be granted separately.
- A `PreToolUse` records a proposal. `PostToolUse` records a return.
  A missing return can be a held tool, denied attempt or unobserved result.
  Neither event certifies successful execution. `PostToolUseFailure` can
  report a host error or interruption. Command text, tool responses, transcripts,
  injected wiki decisions and model internals are outside this path.
- The observer accepts native tool IDs, optional parent tool ID, turn or
  prompt ID and a safe relative file target when provided. A nested patch
  and a surrounding shell keep distinct IDs. The observer never infers
  parentage from order or parses arbitrary shell programs. A missed callback
  logs a generic diagnostic. No complete roster or closed-world guarantee
  follows from a successful callback.

A cooperating host can send typed `capture` events through `host FILE TREE`.
The [event schema](../../src/memory/event.ts) distinguishes native IDs,
attempts, action IDs, turns, results, observation time and admitted time.
A stable native ID deduplicates identical retries. Explicit positions reject
holes. Send `gap` with an inclusive `through` for a known skipped interval.
Do not synthesize a denial from silence.

`measure FILE TREE PROGRAM ARG...` is a local operator command with JSON
stdin. See the [actual invocation](../../scripts/project-memory-demo.mjs).
It requires an executor credential and three admitted classes, `proposal`,
`dispatch` and `test_result`. It writes a dispatch receipt before spawning
the program without a shell. A repeated dispatch returns `RECONCILE` instead
of executing again. Only explicitly approved plain stdout is eligible for
body storage. A timeout, signal or ambiguous launch stays unknown. A zero
exit records this process's result, never contract compatibility or acceptance.
No broker or MCP call can launch an executable.

Do not send raw secrets or unknown binary data. Body permission requires
explicit prior classification by the launcher. A secondary veto rejects
common credential patterns, suspicious encodings and JSON bodies. It cannot
qualify arbitrary free text. The default trial retention is 30 days. The
default body allowance is 64 MiB per actor per archive with an 80% warning.
At quota ordinary results can fall back to marked metadata. The transaction
fails if an optional structured assertion cannot be admitted safely.

## How to query

`agent FILE TREE` exposes agent operations. `host FILE TREE` exposes the
trusted operations authorized by a non-model grant. Start each JSON-lines
connection with `capabilities` under `uc.memory/1`. Use fresh opaque
`requestId` values and keep IDs and arguments stable on retry. The default
audience is `private`. Choose `"audience":"project"` separately. A released
event gets a new project handle with its own order and translated dependencies.
A private parent must be released first.

```json
{"schema":"uc.memory/1","requestId":"lookup","audience":"project","op":"search","params":{"terms":["invoice"],"limit":5}}
```

| Operation | What it returns |
| --- | --- |
| `sessions`, `turns` | Stream summaries and events by `session`, optional `turn` or inclusive ordinal bounds `from` and `to` |
| `coverage` | Explicit gaps, missing declarations, absent or unknown outcomes, and boundaries |
| `search`, `select` | Literal FTS5 terms, optional `kinds`, `session` or `run`, authorized ranks, snippets and selections |
| `read` | An exact `ref`, half-open `lo` and `hi` byte range, digest, span digest and continuation position |
| `neighbors`, `investigate` | Permitted edges or bounded dependency walk, up to 20 records and depth two |
| `sources` | Both directions for `module` or `resource` and optional `revision` or `relation` |
| `describe`, `query` | Relation schemas and an isolated SELECT over approved columns |
| `report`, `ground`, `challenge` | Distinct typed assertions, corrections and counterevidence |
| `state`, `packet`, `suggest`, `modules` | Explicit derived views or experimental comparisons where authorized |

Read base64 chunks of at most 65,536 bytes and follow `continueAt`.
Text reads require valid UTF-8 and both byte offsets at grapheme boundaries,
even for an empty range. Splitting a base letter from its combining accent
or splitting a joined emoji returns `BYTE_BOUNDARY`. Use base64 for arbitrary
spans. Text snippets report their exact, aligned byte range. A digest covers
the complete admitted representation, which may itself be an approved excerpt.
Metadata-only records have no byte body. Do not dereference arbitrary URLs.

Use `select` with literal terms to freeze the matching references. Pass its
`selection` handle to `search` under the same reader and audience.
The search filters the full selection before paging.
Cursors and selections expire after 60 seconds. Paging does not renew the
selection. Any change to the requested archive invalidates its cut. Reissue
the original query on `STALE_VIEW`.
Missing, expired, withdrawn and inaccessible event handles return `UNAVAILABLE`.

Use bound `?` values in `query`. The [SELECT compiler](../../src/memory/select.ts)
accepts named columns, bounded joins, comparisons, grouping, ordering and
a small function list. It generates fresh SQL for a disposable in-memory
SQLite process with a 500 ms timeout. No archive path or connection is passed
to the worker. The worker also sets a SQLite authorizer where supported.
The Node 22 implementation depends on the compiler, projected tables and
worker isolation. Queries return at most 50 rows and 16 KiB. SQL and
derived views use the complete authorized projection. The disposable
worker can still exhaust its time or memory on expensive projections.

A query that reaches the deadline returns `BUSY`. An unavailable worker
returns `UNAVAILABLE`. The broker makes one attempt and withholds all rows
on failure. Back off before another attempt or narrow the query.
Malformed or disallowed SQL returns `QUERY_REJECTED`. Oversized results return `LIMIT`. Basic stream paging, FTS and exact
reads remain separate.

`mcp FILE TREE` starts a stdio server for an approved model destination.
Use `uc_search` with `{"audience":"project","params":{"terms":["invoice"]}}`,
or `thoughtbox_execute` with the following code. Native writes also require
a `requestId` outside `params`.

```js
async () => {
  const page = await tb.memory.search({ audience: "project", terms: ["invoice"] })
  const hit = page.items[0]
  if (!hit) return { coverage: page.coverage }
  return tb.memory.read({ audience: "project", ref: hit.ref, lo: hit.range[0],
    hi: hit.range[1], encoding: "text", view: page.view })
}
```

Discovery and grants are local to the connection. Code Mode permits one
mutation per execution and caps broker responses below 23,000 bytes.
Keep small references in variables. A granted state reader also has dynamic
resources such as `ucmem://local/task/claims`. A live resource can change.
Only an event address identifies immutable evidence.

## Addressed requests

A project can coordinate without history capture. The registry is separate
from history retention. Only grant coordination access within an approved
operational audience. It includes the shared contract catalog and staged
editions. Limit message bodies to material the affected channel may retain.
The [registry tests](../../src/memory/__tests__/registry.test.ts), the
[Hub exercise](../../src/memory/__tests__/hub.test.ts) and `tryReview` in
the demo supply runnable request sequences.

1. An assigner calls `assign` with work ID, current owner, affected task
   channel, module names and expected generation, initially zero. Retained
   dependencies include inputs from other work, assumptions, contract intent,
   citations, document opens and measured consumption.
2. A publisher calls `stageEdition` with the exact body, SHA-256 digest,
   property, suite and transitive pins. Use `previewImpact` before `publish`.
   An optional `propose` with an opening can precede publication. The exact
   proposal ID links the two steps without restarting its reminders.
3. Register a document-open as `reference` with `kind:"opened"` or authorize
   a service grant's `references` list with `file`, `work`, `family` and
   `edition`. An observed Read return can establish that possible dependency.
   A named property and measured load can confirm use. A delayed reference
   rechecks intervening changes, including reversions.
4. Publication and the local review obligation commit together. No recipient
   reply is required. The producer sees owners, reasons and any missing route.
   Without an opening a workspace notice starts immediately. `reviews` shows
   actual senders, the producer's outreach delay, status and replies. `inbox`
   returns only current unanswered requests. A `send` names `review` and
   `generation`. Include `replyTo` to address one request. A producer follow-up
   reuses the workspace request by default. Set `request:true` for a distinct
   question. A `seen` reply stops reminders. Only an explicit review disposition
   marks the review complete. The Hub impact remains independent.
5. `watch FILE TREE` offers due signals on stdout. Use `channel FILE TREE`
   instead for an approved Codex queue or a Claude channel server. It sends
   only routing metadata and requires a host-bound service credential.
   Recheck just before dispatch, retry a failed transport and keep delivery
   distinct from a reply. The trial schedule is immediate, then 30, 60 and
   90 seconds. At 120 seconds the question stays pending and marked overdue.
   A reconnect skips missed intervals. No worker starts automatically.
6. For local wiki checks, set `UNICOMPLEX_REVIEW_CREDENTIAL` only in the
   selected host's isolated hook environment. The credential must match
   the actual host session, child and worktree. This enables the
   [additional full read](decision-wiki.md#extra-delivery-for-addressed-requests)
   for newer pending requests. Messages cannot authorize edits.
   Use one wiki handler. See [package provenance](../../packages/decision-wiki/UPSTREAM.md).

To mirror messages in the real Hub, initialize with `init DIR TREE WORKSPACE MESSENGER`.
Use actual durable agent IDs and affected problem IDs. Dedicate the messenger
to workspace notices. Invoke `route FILE TREE http://127.0.0.1:PORT/mcp/modern`
under each sender's own `route` service grant. It sends changes through
`recordWorkChange` and messages through `postMessage` with stable command
IDs. It reads back affected channels and reports queued or failed routes for
retry. A local receipt does not prove a remote write. No code calls
`acknowledgeImpact` on a reader's behalf. The optional `import FILE TREE URL
SOURCE_EPOCH AFTER` reads contiguous Hub journal metadata in pages of 100
under a separate Hub importer lease. No channel bodies enter the archive.

## Versioned inputs and acceptance

Use `seal` with the task, measured tree digest, environment and selected
roots at their expected serials. The registry rejects cycles and mixed pins.
A sealed input and an observed load are separate. `attestConsumption` binds
an exact digest to a pin, owner, run and generation. `checkReferences`
distinguishes pinned, loaded, available, checked, reviewed and withdrawn.
`poll FILE TREE FAMILY RELATIVE_FILE` optionally checks a local file's
current bytes every five seconds. A poll cannot detect unobserved intermediate
versions. The registry retains each recorded publication separately.

Seal a successor with a parent and use `adopt` with the original run,
manifest, current generation and exact successor. No message or publication
repins a run. This pilot asks for re-verification of all unproven inputs.
A separate verifier can call `verifyOutput` for the exact target, output,
approved pins, suite and current governance checks. `commitAcceptance`
requires a fresh proof and a separate release grant. Publication, revocation,
withdrawal, wrong output, lost ownership and stale generations can prevent
acceptance. This records a local receipt. The verifier must actually run
the checks and attest them. The registry cannot inspect external build
systems, prove their truth or release a real artifact.

## Grounding and optional feedback

A proposal accepts `grounding` with `status` of `cited`, `none` or `unknown`.
A missing field stays unreported. Each source names a resource, property and
optional revision, locator and target. The proposal freezes the worktree's
Decision Wiki mapping, including overlapping modules. An unallocated source
on several targets stays at action scope. A correction references the
proposal and superseded declaration. Curated associations remain separate.
The `modules` experiment requires caller-supplied frozen positive sizes,
tags, declared coverage and a basis. It reports distinct families, missing
tags, counts, topic shares and scores. A missing mapping disables scoring
for that population. No score edits the wiki.

Claims retain evidence, a testable falsifier and up to three search terms.
Rebuild views from one authorized archive. Current support requires a
bound task, consumed live run, snapshot, environment, tool and validator.
Two independent trusted measurement families can corroborate a scoped
claim. Repeated reports cannot. A challenge marks dependent claims
questioned even after its text expires. A direct ref, explicit tool or
binding lookup takes precedence over experimental ranking.

`suggest` defaults to raw lookup. Try `one`, `full` and `corroborated` with
evidence-only, tool-only or combined lanes in the
[feedback tests](../../src/memory/__tests__/feedback.test.ts). Compare
the displayed list, base, raw order, displaced items and conflicts.
Suggestions cannot execute tools. `packet` builds a bounded draft for
explicit retrieval only. A cooperating host can separately record exposure.
When a wiki is present this pilot withholds packets and discretionary
steering because it cannot prove priority on the host. There is no automatic
injection, semantic model, autonomous investigation or claim of model uplift.

## Validation and release limits

```sh
pnpm test:wiki
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
pnpm demo:memory
# Run the standalone suite with Node 24.
pnpm test:wiki:standalone
```

The first wiki command builds the bundled plugin and runs both host adapters
against disposable fixtures, including the pinned package comparison and a
[race between the CLI and the bundled writer](decision-wiki.md#concurrent-decision-writers).
The standalone suite checks interrupted writes, reader visibility during
publication, independent appends and competing supersessions.
The Vitest suite uses a real in-process celld reducer, a controlled clock and
injected transport failures. Its routing check is local. A signed-in
[direct-use run](decision-wiki.md#direct-use), independent client delivery,
real reconnects, cross-agent conduct, release compatibility and the
[behavior trial](../research/project-memory/evaluation.md) remain distinct
qualification steps. Use separate temporary profiles. Do not point this
checkout at existing installations.

Withdrawal cascades through stored edges and released copies under the same
SQLite transaction. A stale archive behind the independent control watermark
is rejected. The pilot cannot safely reactivate a restored authority, prove
physical sanitization, recall prior exposure or reconcile disconnected
replicas. Temporary credential files, registry entries and operational
receipts need separate lifecycle management. Intake is synchronous with no
crash-resilient offline spool. Metadata pressure, large histories, arbitrary
opaque content, historical backfill, automatic promotion into organizational
memory and multi-host deployment remain unqualified. Stop optional workers
and revoke their grants to stand down. Do not overwrite newer controls or wiki
records during rollback.
