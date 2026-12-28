# A project event ledger for Unicomplex, with guarded cross-agent feedback

**Status:** proposal, not implemented. **Baseline:** `main` at `8f95a1f`, with the committed rename at `01d74ce`. Names below use the renamed form. Line references are to `8f95a1f` unless marked.

## 1. Recommendation

1. **Store history in one SQLite file per project, owned by the Hub process.** Keep it out of the `WorkspaceCell` snapshot. In my test, putting 2,000 events in the snapshot wrote 1,004 times the logical bytes of an append-only table.
2. **Treat the ledger as authoritative for a narrow claim:** what the Hub received, from which credential, and in what commit order. It is not authoritative for whether a payload is true, whether the record is complete, or when events really happened.
3. **Attach a coverage statement to every answer.** Clients crash and capture different things, so "no matching rows" must never read as "it didn't happen".
4. **Run agent SQL against a scratch copy that holds only rows the caller may read.** Don't filter results from a shared index. In my test, a filtered full-text index leaked the existence of restricted rows through its ranking scores.
5. **Ship feedback into retrieval switched off.** In simulation it raised first-try hits from 0.358 to 1.000 while the belief was right. After the belief became wrong, the right document stayed unfound in 92.7% of episodes, against 23.7% without it.
6. **Keep D-0010 delivery independent of all this.** Nothing in the ledger can count as a delivery receipt or unlock an edit.

The central claim, that a faithful noisy record beats an LLM-written fact graph, survives only in part. The record fixes provenance, because anyone can re-read the original evidence. It does not fix missing capture, false reports, or a wrong belief steering later searches. Sections 6 to 9 handle those cases.

## 2. What exists and what is proposed

| Seam | Today | Consequence |
|---|---|---|
| Coordination journal | `WorkspaceCell` has an `events` table and a JSON snapshot rewritten on each accepted command (`src/celld/worker/workspace-cell.ts:47`, `:228`) | Good for coordination, wrong for high-volume capture |
| State growth | Messages, changes and impacts accumulate in the snapshot (`src/celld/domain/state.ts:106`) | Write cost grows with history |
| Idempotency | Same ID and hash replays; same ID with a different hash is rejected (RFC 0001, "Cell command semantics") | Reuse these semantics |
| Journal readers | Require strictly contiguous sequences (`src/celld/client.ts:268`, `src/http/impact-events.ts:89`) | The ledger must also be gap-free |
| Identity | Local mode accepts any existing `agentId` (`src/hub/identity-resolver.ts:43`), and members can see each other's IDs | An `agentId` is a name, not a credential |
| Unauthenticated reads | The snapshot route skips membership checks (`src/http/hub-http.ts:64`). `/events` streams event data to any client (`src/http/event-stream.ts:66`) | Ledger content must not use either path |
| Code Mode | Results are cut at 24,000 characters (`src/code-mode/execute-tool.ts:22`). `node:vm` is documented there as not a security boundary (`:464`) | Page by size and keep tokens out of it |
| Enrollment at `01d74ce` | A UUID in the Git common directory maps to private state. A fresh clone starts unenrolled | The UUID is a locator, not a secret, and doesn't unify clones |
| Local project DB | `project.mjs` holds a write lock across network calls (`plugins/agentcad-impact/project.mjs:73`, `:101`) | Capture needs its own file |
| Impact matching | Contract references match by exact string. Scopes compare path segments literally (`src/celld/domain/reducer.ts:99`) | See the finding below |

**Finding in current behavior.** An intent on `src/**` does not match a change to `src/celld/client.ts`, because `**` is compared as an ordinary segment. An intent on `src` does match. I confirmed this with a copy of the function. This study's own work intent used `src/**`, `plugins/**` and `docs/**`, so it had the same gap. Either reject glob characters or strip a trailing `/**`. That is a separate fix from this proposal.

Everything from here on is proposed.

## 3. Storage placement

| Option | For | Against | Decision |
|---|---|---|---|
| Inside the `WorkspaceCell` snapshot | Atomic with coordination | Rewrites all history per event | Reject |
| Extra tables in the same cell | Atomic, linear writes | Capture competes with claims and impacts for one single-threaded cell | Reject |
| A separate cell class per project | Failover already exists for cells | celld is a canary under RFC 0001. Full-text support and limits there are untested | Later option |
| **Hub-owned SQLite, one file per project** | No new service, one writer, linear writes, separate retention | One volume is a single point of loss | **Choose for v1** |
| The plugin's local database | Works offline | Not shared, not central | Use for the outbox only |

Files:

```text
$HUB_DATA_DIR/memory/<projectId>/ledger.sqlite     authoritative
$HUB_DATA_DIR/memory/<projectId>/ledger.key        MAC key, mode 0600
$HUB_DATA_DIR/memory/<projectId>/derived.sqlite    disposable
<private state>/<projectId>/memory-outbox.sqlite   per machine
```

One file per project means a forgotten `WHERE project_id = ?` cannot leak across projects. Clients reach the ledger over HTTP and never open the file, which also avoids sharing a WAL database across the Docker boundary.

The coordination journal stays authoritative for coordination. The ledger imports it by cursor and never writes back, so no operation has to commit to two stores.

## 4. Schema

I loaded these statements in SQLite 3.51.0 with a small set of synthetic rows. For that run only, `ref_visibility` used `RAISE(IGNORE)` so the script could continue.

```sql
PRAGMA journal_mode = WAL;          -- not exercised by the in-memory test
PRAGMA synchronous = FULL;          -- not exercised by the in-memory test
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;     -- required, see E3
PRAGMA secure_delete = ON;

CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
-- keys: schema_version, project_id, ledger_epoch, purge_epoch

CREATE TABLE principal(
  principal_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('writer','reader','operator')),
  agent_id TEXT,
  token_digest BLOB NOT NULL UNIQUE,
  created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT) STRICT;

CREATE TABLE capture_session(
  session_key TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principal,
  host TEXT NOT NULL, host_session_id TEXT NOT NULL,
  capture_manifest TEXT NOT NULL CHECK(json_valid(capture_manifest)),
  opened_at TEXT NOT NULL, closed_at TEXT,
  final_client_seq INTEGER,         -- highest number the client says it assigned
  UNIQUE(host, host_session_id)) STRICT;

CREATE TABLE event(
  seq INTEGER PRIMARY KEY,          -- Hub commit order, gap-free
  session_key TEXT NOT NULL REFERENCES capture_session,
  client_seq INTEGER NOT NULL CHECK(client_seq > 0),
  kind TEXT NOT NULL,
  evidence_class TEXT NOT NULL
    CHECK(evidence_class IN ('observed','reported','imported')),
  visibility TEXT NOT NULL CHECK(visibility IN ('project','session')),
  task_ref TEXT, path TEXT, tool TEXT, exit_code INTEGER,
  occurred_at TEXT NOT NULL,        -- client clock, untrusted
  received_at TEXT NOT NULL,        -- Hub clock
  request_mac BLOB NOT NULL,
  capture_flags INTEGER NOT NULL DEFAULT 0, -- 1 redacted, 2 truncated, 4 withheld
  UNIQUE(session_key, client_seq)) STRICT;
CREATE INDEX event_path ON event(path, seq) WHERE path IS NOT NULL;
CREATE INDEX event_task ON event(task_ref, seq) WHERE task_ref IS NOT NULL;

CREATE TABLE content(
  seq INTEGER PRIMARY KEY REFERENCES event,
  media_type TEXT NOT NULL, body TEXT NOT NULL,
  original_bytes INTEGER NOT NULL) STRICT;

CREATE TABLE event_ref(
  seq INTEGER NOT NULL REFERENCES event,
  rel TEXT NOT NULL CHECK(rel IN ('supports','contradicts','supersedes','about')),
  target_seq INTEGER NOT NULL REFERENCES event,
  PRIMARY KEY(seq, rel, target_seq),
  CHECK(target_seq < seq)) STRICT;  -- the graph cannot contain a cycle
CREATE INDEX event_ref_target ON event_ref(target_seq, rel);

CREATE TABLE purge(
  seq INTEGER PRIMARY KEY REFERENCES event, reason TEXT NOT NULL,
  requested_by TEXT NOT NULL REFERENCES principal, purged_at TEXT NOT NULL) STRICT;
CREATE TABLE quarantine(
  received_at TEXT NOT NULL, session_key TEXT NOT NULL,
  client_seq INTEGER NOT NULL, code TEXT NOT NULL) STRICT;
CREATE TABLE delivery(              -- which rows were returned to which session
  session_key TEXT NOT NULL REFERENCES capture_session,
  seq INTEGER NOT NULL REFERENCES event,
  delivered_at TEXT NOT NULL, PRIMARY KEY(session_key, seq)) STRICT;

CREATE TRIGGER event_next_only BEFORE INSERT ON event
WHEN NEW.seq IS NOT (SELECT coalesce(max(seq),0)+1 FROM event)
BEGIN SELECT RAISE(ABORT,'SEQ_NOT_NEXT'); END;
CREATE TRIGGER event_no_update BEFORE UPDATE ON event
BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event
BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
CREATE TRIGGER ref_no_update BEFORE UPDATE ON event_ref
BEGIN SELECT RAISE(ABORT,'REF_IMMUTABLE'); END;
CREATE TRIGGER ref_no_delete BEFORE DELETE ON event_ref
BEGIN SELECT RAISE(ABORT,'REF_IMMUTABLE'); END;
CREATE TRIGGER ref_visibility BEFORE INSERT ON event_ref
WHEN (SELECT visibility FROM event WHERE seq=NEW.seq)='project'
 AND (SELECT visibility FROM event WHERE seq=NEW.target_seq)='session'
BEGIN SELECT RAISE(ABORT,'REF_LESS_VISIBLE'); END;
CREATE TRIGGER purge_apply AFTER INSERT ON purge
BEGIN DELETE FROM content WHERE seq=NEW.seq; END;

CREATE VIEW belief_state AS WITH RECURSIVE
refuted(seq) AS (
  SELECT target_seq FROM event_ref WHERE rel='contradicts'
  UNION SELECT r.seq FROM event_ref r
    JOIN refuted b ON r.target_seq=b.seq AND r.rel='supports'),
up(claim,seq) AS (
  SELECT seq,seq FROM event WHERE kind='belief'
  UNION SELECT up.claim,r.target_seq FROM up
    JOIN event_ref r ON r.seq=up.seq AND r.rel='supports'),
roots(claim,n) AS (
  SELECT up.claim,count(*) FROM up
    JOIN event e ON e.seq=up.seq AND e.evidence_class='observed'
    JOIN content c ON c.seq=e.seq GROUP BY up.claim)
SELECT b.seq, b.session_key, b.task_ref, coalesce(n,0) AS live_roots,
  CASE WHEN EXISTS(SELECT 1 FROM event_ref s
                   WHERE s.target_seq=b.seq AND s.rel='supersedes') THEN 'superseded'
       WHEN b.seq IN refuted THEN 'contested'
       WHEN coalesce(n,0)=0 THEN 'unsupported'
       ELSE 'active' END AS status
FROM event b LEFT JOIN roots ON claim=b.seq WHERE b.kind='belief';
```

Four choices need explaining:

- **No `AUTOINCREMENT`.** An ignored replay still uses up a number. Two replays between events 2 and 3 produced `1,2,5`. Existing journal readers would treat that gap as corruption.
- **Triggers alone don't guarantee immutability.** With SQLite's default settings, `INSERT OR REPLACE` overwrote a protected row without firing the delete trigger. The connection must enable `recursive_triggers`, and `event_next_only` closes the same hole from the insert side.
- Use a keyed retry fingerprint for small sensitive inputs. Limit its lifetime.
- **Beliefs are ordinary `reported` events.** Their current status is computed, so it can be rebuilt and can't drift from the evidence.

`derived.sqlite` holds a full-text index over project-visible content only, built with FTS5's `secure-delete` option. It records `built_through_seq`, `purge_epoch` and a schema version. If any of these is inconsistent, delete the file and rebuild it.

## 5. Capture and ingest

### What is captured

Capture tool name, exit status, affected paths, bounded output, explicit agent reports, and imported coordination events. Never capture hidden reasoning, whole transcripts, environment variables or credential files.

- **Allowlist by tool.** Unknown tools store an envelope with no content and the `withheld` flag.
- **Redact before writing to the outbox**, so a secret is not left on local disk. Pattern matching will miss some secrets, which is why purge exists.
- **Cap content at 16 KiB**, keeping the head and tail. Store the original size and set the `truncated` flag.
- **Default to `session` visibility.** A project opts tools into `project` visibility by configuration.

### Client differences

Each session declares a capture manifest listing the hook events it can observe. Current plugin configuration registers `PostToolBatch` for Claude Code and `PreModelRequest` for Codex (`hooks/hooks.json:35`, `codex-hooks.json:43`). The wiki reference says Codex does not echo a delivered result to that callback. I did not capture live payloads from either client, so phase 0 must confirm each field before a manifest may claim it.

### Outbox and ingest

The hook assigns `client_seq` and writes to the outbox in one local transaction, then exits. A sender posts batches of at most 200 events or 1 MiB. A capture failure logs a warning and exits 0, because losing memory must not stop work.

```text
ingest(token, sessionKey, batch):
  principal := authenticate(token); require it owns sessionKey
  BEGIN IMMEDIATE
  for item in batch ordered by clientSeq:
    mac := HMAC(ledgerKey, canonicalJson(item without transport fields))
    prior := SELECT seq, request_mac WHERE (sessionKey, clientSeq)
    if prior and same mac:       ack replayed(prior.seq)
    else if prior:               quarantine; ack IDEMPOTENCY_KEY_REUSED
    else:
      seq := max(seq) + 1
      insert event, content, refs
      ack accepted(seq)
  COMMIT, then reply
```

The Hub sets `evidence_class`. The hook route yields `observed`, the reporting tool yields `reported`, and the journal importer yields `imported`. A client cannot choose its own class.

References inside a batch may name an earlier `clientSeq`, which ingest resolves to a `seq`. An unresolved reference is rejected with that item, not silently dropped.

### Crash behavior

| Failure | Result |
|---|---|
| Hook dies before the outbox commit | The event is lost, and no number was assigned to reveal it |
| Sender dies before posting | The row stays pending and is sent later |
| Hub dies before commit | Nothing is stored and the retry succeeds |
| Hub commits, reply is lost | The retry returns the original `seq` |
| Outbox is deleted | Coverage shows a gap if a later checkpoint arrives |
| Ledger restored from backup | Increase `ledger_epoch`. Old cursors are rejected, so reused numbers can't be confused |

The first row is a real limit: a crash before the outbox write is invisible to everyone.

### Importing the coordination journal

A Hub task reads `transport.events(workspaceId, after, limit)` and ingests rows under a synthetic session named `journal:<workspaceId>`, with `client_seq` set to the journal sequence. Replay handling and coverage then work unchanged. Import only the workspace tied to the project's enrollment. Reading journal events currently requires membership (`src/celld/routed-handler.ts:174`), so importing any other workspace would widen access.

## 6. Reading

### Operations

HTTP routes sit under `/memory/v1/projects/:projectId`, and every route requires a bearer token.

```ts
interface Coverage {
  sessions: { sessionKey: string; state: "complete" | "missing" | "open";
              missing?: number; manifest: string[] }[];
  purgedInRange: number;
  absenceIsMeaningful: boolean;  // true only if all sessions in scope are complete,
}                                // nothing was purged, and manifests cover the kind

interface Page<T> { rows: T[]; head: string; next?: string;
                    truncated: boolean; coverage: Coverage }

POST /sessions          { host, hostSessionId, captureManifest } -> { sessionKey, token, ackedThrough }
POST /events:batch      { sessionKey, events }                   -> { acks, head }
POST /sessions/:key/checkpoint { finalClientSeq, closed? }       -> { coverage }
GET  /events?after=&limit=&maxBytes=                             -> Page<Event>
GET  /events/:seq       exact row                                -> Page<Event>
POST /search            { text, kinds?, path?, task?, limit, stateMode } -> Page<Hit>
POST /query             { selection, sql, params, budget }       -> Page<Row>
POST /purge             { seqs, reason }   operator only         -> { purged, purgeEpoch }
```

Models use a local stdio MCP server, `unicomplex-memory`, packaged like the existing wiki server. It holds the token, so the token never enters model context or Code Mode. Its tools are `memory_describe`, `memory_search`, `memory_read`, `memory_query` and `memory_report`. The two existing Hub tools stay unchanged.

A cursor is `m1.<epoch>.<seq>`. Never page by timestamp. In the test, an event created at time 105 was committed after a reader had reached time 130: a time cursor missed it and a sequence cursor returned it.

### SQL over permitted rows

`memory_query` does not run on the ledger:

1. Resolve the caller, then select permitted rows in a bounded range. The default maximum is 50,000 rows or 32 MiB.
2. Pipe those rows to a short-lived child process, which loads them into an in-memory database.
3. Accept one statement that starts with `SELECT`, `WITH` or `VALUES`. This matters because `ATTACH` could otherwise open the real ledger file.
4. Kill the process after two seconds. Return at most 500 rows or 20,000 characters.

A child process is used because `node:sqlite` calls are synchronous and would block the Hub. I have not tested whether stopping a worker thread interrupts a running SQLite call, so the design does not depend on it.

The tradeoff is that whole-history SQL is unavailable in one call. An agent searches first, then queries a selected range.

### Reading large histories

The record is addressed by reference, so an agent can list sessions, search, read exact ranges and refine. That is separate from recursive inference, where a model delegates subsets to other model calls. v1 makes no server-side model calls. If a client delegates, the suggested budget is depth 1, 12 reads and 200,000 characters per question, and the parent must cite `seq` values it can re-read.

## 7. Authorization and trust

The access rule is one shared function used by every read path:

```text
canRead(p, e) =
  p.token is valid, unexpired and unrevoked
  AND ledger file = p.project
  AND (e.visibility = 'project' OR e.session_key is owned by p)
```

An unreadable row and a nonexistent row return the same `NOT_FOUND`. Purged rows return their envelope with `content: null`. Operators can purge, but the role gives no extra read access.

**Non-collaborators** are included: any session enrolled in the project can read project-visible rows without sharing a task. A separate clone has its own enrollment and needs an explicit attach by its owner.

**Getting the first token.** The first local caller to enroll a project receives an operator secret, stored in the private state directory. Later sessions need it to open. This is trust on first use, no stronger than the machine account. It stops one agent posing as another by copying a visible `agentId`. It does not stop a malicious process running as the same user, which can read the token file.

**Remote use is out of scope for v1.** The identity resolver has a hosted mode, but its own comments say the server only wires local mode today. Remote access needs authenticated principals and TLS first.

**Stored text is untrusted.** Tool output can contain instructions written by an attacker. Return it as quoted data with its evidence class and source. Never place it in system instructions, and never let it change permissions, approve a tool or start a write.

**`observed` has a limited meaning.** It says a hook reported this tool result. It doesn't mean the tool told the truth.

## 8. Feedback into retrieval and tool discovery

### The comparison that matters

- **Condition C:** the agent sees current beliefs in its context.
- **Condition D:** the same beliefs also influence what retrieval returns and which tools are suggested.

This borrows an idea from Mozer et al., where later representations feed earlier processing. Here it is only an analogy at the level of the harness. The model is frozen and nothing is claimed about its internals.

### Rules for D

1. **Only `active` beliefs from the caller's own task may influence retrieval.** Another agent's belief can appear as a result but cannot steer.
2. **Reserve three of every five results for the unmodified query.** Beliefs may fill the other two. Each result says which path produced it.
3. **Anything can switch steering off; only observed evidence can switch it on.** A `contested`, `unsupported` or `superseded` belief has no influence. A false objection costs only a return to normal search.
4. **Count evidence, not agreement.** Three agents repeating one observation have one root, and results show `live_roots`.
5. **Tool hints are additive.** They may point to an operation already in the catalog. They cannot hide, add, authorize or run one.
6. **Every response names the beliefs that influenced it**, and `stateMode: "off"` always works.

```text
search(caller, q, limit, stateMode):
  plain := rank(q) over permitted rows
  if stateMode = off or no eligible beliefs: return plain[0:limit]
  steered := rank(q + bounded terms from eligible beliefs)
  keep := ceil(0.6 * limit)
  return plain[0:keep] + first unseen rows of steered up to limit, labelled
```

### Telling agents that evidence changed

The `delivery` table records which rows each session received. When one of them becomes contested or is purged, that session's next memory call includes `invalidated: [seq, ...]`. This is a pull, so an idle agent learns nothing until it calls.

For active dependencies, use the existing impact path. An agent relying on belief 42 declares the contract reference `memory:<projectId>:42`. The agent that disproves it calls `recordWorkChange` with the same reference. Exact-string matching already supports this, including the target's channel and acknowledgment. The ledger never sends an impact by itself.

### D-0010 is unaffected

- The wiki engine must not import `src/memory`, and memory code must not read or write wiki delivery state. Enforce both in `src/__tests__/architecture.test.ts`.
- Memory hooks are separate entries, never return a permission decision, and never add context at `PreToolUse`, `PostToolBatch` or `PreModelRequest`. This keeps them from competing with a decision being delivered.
- A ledger row saying that a decision was read or delivered is history, not a receipt.
- If a belief conflicts with a governing decision, the decision governs. The belief may be cited as a reason to propose a change.

## 9. State transitions

| Object | Transitions |
|---|---|
| Outbox row | `pending` → `acked`, or `pending` → `quarantined`. Acked rows are kept seven days for recovery |
| Session | `open` → `open` with a checkpoint → `closed`. After 24 hours of silence it is reported as `open`, never assumed complete |
| Belief | `active` → `contested`, `unsupported` or `superseded`. To revive one, append a new belief citing live evidence |
| Content | `present` → `purged`, one way |

A turn's `Stop` hook sends a checkpoint, not a close, because more turns may follow.

**Retention.** The suggested default is 30 days for `session` content and 180 days for `project` content. Envelopes and references remain. Purging increments `purge_epoch` and forces an index rebuild. Backups must expire on the same schedule, or purged content survives there. If an envelope itself is sensitive, for example a path, the only complete remedy is to delete the project ledger and start a new epoch.

**Conflicting views.** Conflicts are stored, not resolved. Both reports remain, and readers see each side with its evidence.

## 10. Worked example

Agents A, B and C work on related tasks. N joins later and shares no task with them. The rows match experiment E1.

| Step | Ledger |
|---|---|
| A sees a 401 with the Authorization header missing after the proxy | 1, observed |
| A concludes the proxy strips the header | 2, belief, supports 1 |
| B repeats it, citing A. C "confirms" it, citing B | 3 and 4, beliefs |
| B's delayed outbox delivers an earlier test: a direct call also returns 401 | 5, observed |
| B reports that the proxy is not at fault | 6, supports 5, contradicts 2 |

After row 4, three agents agree but there is **one** observed root. After row 6, beliefs 2, 3 and 4 all become `contested`, though nobody edited them.

| | No shared record | C: ledger, no steering | D with guards |
|---|---|---|---|
| Before row 6 | N repeats the investigation or trusts a chat summary | N finds the claim and sees one root | As C. N has no belief of its own, so nothing is steered |
| A's later searches | Rely on A's own context | Plain ranking, unless A writes the belief into its query | Two of five results favor the proxy |
| After row 6 | N may never learn of the reversal | N sees the claim is contested and reads row 5 | Steering stops at A's next call |
| "Did anyone test without the proxy?" | Unknown | Row 5. Before it arrived: no rows, but B's coverage was incomplete | Same as C |

In the last row, before row 5 arrived, the correct answer was "unknown". Coverage is what separates that from "no".

## 11. Experiments

All data is synthetic. SQL ran in SQLite 3.51.0 with `:memory:`. The simulation ran in the MCP JavaScript sandbox. No model, product code, disk, network or celld was involved, except that E8 copies one pure function.

| ID | Question | Observed |
|---|---|---|
| E1 | Do replay, reversal, purge and coverage behave as designed? | Yes for the scripted cases |
| E2 | Do ignored replays leave gaps? | `AUTOINCREMENT` gave `1,2,5`; lookup then `max+1` gave `1,2,3` |
| E3 | Do triggers make rows immutable? | **No** by default: `INSERT OR REPLACE` overwrote the row. The corrected guards held |
| E4 | What does snapshot placement cost? | 126.9× at 250 events, 1,004.3× at 2,000 |
| E5 | Does filtering a shared text index hide restricted rows? | **No**: a visible row's score moved from −0.800515 to −0.000001 |
| E6 | Does purging remove indexed terms? | **Not always**: the term stayed in an index block without `secure-delete` |
| E7 | What do 100,000 events cost in memory? | 40.3 MB, or 61.7 MB with the index; ranked query 3 ms; 45,000-row snapshot 30 ms |
| E8 | Do `**` scopes match descendants today? | **No** |
| E9 | Does steering retrieval help, and what happens after a reversal? | Large gain before, large harm after |

**E9 in detail**, where the model never writes its belief into its own query:

| Condition | Hit before reversal | Not found within 6 tries, belief stays | Not found, 70% of beliefs invalidated |
|---|---|---|---|
| C | 0.358 | 0.237 | 0.249 |
| D, naive | 1.000 | 0.927 | 0.446 |
| D, guarded | 1.000 | 0.383 | 0.296 |

- **D may have no advantage over C.** If the model already writes its belief into its queries, C also reaches 1.000 before the reversal, and it gets stuck just as often as naive D (0.927). Measure how often real agents do this before building D.
- **Guards reduce the harm but don't remove it.** Guarded D still recovered less often than unsteered C.
- **The guarded rows with `pSelf` above 0 are too favorable.** The simulation lets the harness recover an unsteered ranking even when the model wrote the belief into the query. A real harness couldn't. Only the `pSelf = 0` rows support a comparison for guarded D.

These numbers show a mechanism. The corpus, weights and number of causes are invented, so they don't predict effect sizes for real agents. E7 times one in-memory process and says nothing about disk or contention.

## 12. Costs

- **Storage:** about 0.6 KB per event at a mean body of 346 bytes, including the index. Real tool output will be larger. A million events at 4 KB each is roughly 4 GB before indexing, so the size cap and retention matter more than row count.
- **Model usage:** capture, ingest and ranking make no model calls. Tool descriptions and returned rows do use context, and I haven't measured how much.
- **Latency:** the hook does one local write. Network sending happens outside the hook.
- **Operations:** there is another file to back up, and a purge duty that covers backups.

## 13. Integration, migration and rollback

**New files:** `src/memory/` for contracts, ledger, ingest, authorization, search, coverage, journal import and the query child; `src/http/memory-http.ts` for routes; `memory.mjs` and `memory-server.mjs` in the plugin. Compose them in `src/index.ts`, beside the event backend. `src/hub` must not import `src/memory`, which the existing architecture test already prevents.

**Startup check:** the Docker image uses `node:22-slim`. Confirm that `node:sqlite`, FTS5 and `secure-delete` all work there. If FTS5 is missing, disable search and keep exact reads.

**Migration:** none for existing data. Don't backfill transcripts, thoughts or old channels, because nobody agreed to that use. Journal import starts at the current head unless the project owner asks for history. Renamed and older enrollments work, since the ledger is keyed by the UUID both already store.

**Rollback:** set `UNICOMPLEX_MEMORY=off`. Routes unmount, hooks exit silently, and the MCP server lists no tools. Existing coordination and wiki behavior don't depend on the ledger. Keep or delete the ledger file as the owner decides. An older plugin version ignores the separate outbox file.

## 14. Acceptance and adversarial tests

| Test | Pass condition |
|---|---|
| Kill the Hub after commit and before reply, 1,000 times | No duplicates and no gaps |
| Two senders for one session | One row per `client_seq` |
| Replay with changed content | Quarantined, original unchanged |
| `INSERT OR REPLACE`, `UPDATE` and `DELETE` on events | All fail on every connection the code opens |
| Copy another agent's `agentId` | Cannot write or read as that agent |
| Add restricted rows, then repeat a search | Byte-identical results and scores |
| `ATTACH`, `VACUUM INTO`, a second statement or an endless recursive query | Rejected or killed, and the Hub stays responsive |
| Tool output containing instructions | Returned as data, with no tool call or permission change |
| Three agents echo one claim | `live_roots` is 1 |
| Delete part of an outbox, then ask an absence question | `absenceIsMeaningful` is false |
| Purge a unique string | Absent from the ledger, WAL, index and expired backups |
| Restore an old backup | Old cursors are rejected |
| Memory on, off, crashing, or full of claims that decisions were delivered | D-0010 behavior identical in every case |

Run the last test with real Claude Code and Codex sessions through the existing direct-use workflow. Judge it by what reached each client, the order of held changes and the files on disk.

## 15. Rollout

| Phase | Scope | Gate to continue |
|---|---|---|
| 0 | Record live hook payload shapes in a disposable project | Each manifest field confirmed per client |
| 1 | Capture and exact reads, one opted-in project | Crash and authorization tests pass, D-0010 unchanged |
| 2 | Search, SQL and coverage | Score-leak, runaway-query and purge tests pass |
| 3 | Beliefs shown in context (C) | Agents cite evidence rows correctly in a reviewed sample |
| 4 | Guarded steering (D), experiment only | The live comparison below passes |

**Live comparison for phase 4.** Use the same frozen model and the same tasks, paired across standard history (A), on-demand memory (B), C and D. Half the tasks include a mid-task reversal. Measure the first action after compaction, repeated information gathering, recovered conclusions, invented state, recovery after reversal, and cost per success. Also record how often the model writes its belief into its own queries.

I suggest enabling D only if both of these hold, with thresholds fixed before the run:

- Repeated information gathering falls by at least 20% compared with C.
- Recovery after reversal is no more than 5 percentage points worse than C, using the 95% confidence bound.

If agents already steer their own queries, stop at phase 3 and drop D.

## 16. Open risks

1. A crash before the outbox write leaves no trace.
2. Redaction will miss some secrets.
3. Contradiction spreads to every dependent belief, even one with separate good evidence. That is cautious but may retire useful beliefs too easily.
4. A careless agent can contest beliefs freely. The cost is lost steering, not lost data, but it adds noise.
5. Losing the Hub volume loses the ledger, apart from the last seven days still in outboxes.
6. The same-user trust boundary is weak, and v1 does not improve it.

**For the Codex reviewer,** the claims most worth attacking are the statement allowlist in section 6, the reference visibility rule, the assumption that one Hub process writes each ledger, and the E9 simulation design.

## Appendix: reproducible scripts

### E1. Ledger behavior

```sh
sqlite3 :memory: "
CREATE TABLE session(session_key TEXT PRIMARY KEY, agent TEXT NOT NULL, final_client_seq INTEGER);
CREATE TABLE event(seq INTEGER PRIMARY KEY, session_key TEXT NOT NULL REFERENCES session, client_seq INTEGER NOT NULL, kind TEXT NOT NULL, class TEXT NOT NULL CHECK(class IN('observed','reported')), visibility TEXT NOT NULL CHECK(visibility IN('project','session')), occurred_at INTEGER NOT NULL, payload_hash TEXT NOT NULL, UNIQUE(session_key,client_seq));
CREATE TABLE content(seq INTEGER PRIMARY KEY REFERENCES event, body TEXT NOT NULL);
CREATE TABLE event_ref(seq INTEGER NOT NULL, rel TEXT NOT NULL CHECK(rel IN('supports','contradicts')), target_seq INTEGER NOT NULL, PRIMARY KEY(seq,rel,target_seq), CHECK(target_seq<seq));
CREATE TABLE quarantine(session_key TEXT, client_seq INTEGER, payload_hash TEXT, code TEXT);
CREATE TABLE purge(seq INTEGER PRIMARY KEY, reason TEXT NOT NULL);
CREATE TRIGGER purge_apply AFTER INSERT ON purge BEGIN DELETE FROM content WHERE seq=NEW.seq; END;
CREATE VIEW ingest AS SELECT e.session_key,e.client_seq,e.kind,e.class,e.visibility,e.occurred_at,e.payload_hash,c.body FROM event e LEFT JOIN content c USING(seq);
CREATE TRIGGER ingest_row INSTEAD OF INSERT ON ingest BEGIN
 INSERT INTO quarantine SELECT NEW.session_key,NEW.client_seq,NEW.payload_hash,'IDEMPOTENCY_KEY_REUSED' WHERE EXISTS(SELECT 1 FROM event WHERE session_key=NEW.session_key AND client_seq=NEW.client_seq AND payload_hash<>NEW.payload_hash);
 INSERT INTO content SELECT coalesce((SELECT max(seq) FROM event),0)+1,NEW.body WHERE NOT EXISTS(SELECT 1 FROM event WHERE session_key=NEW.session_key AND client_seq=NEW.client_seq);
 INSERT INTO event SELECT coalesce((SELECT max(seq) FROM event),0)+1,NEW.session_key,NEW.client_seq,NEW.kind,NEW.class,NEW.visibility,NEW.occurred_at,NEW.payload_hash WHERE NOT EXISTS(SELECT 1 FROM event WHERE session_key=NEW.session_key AND client_seq=NEW.client_seq);
END;
CREATE VIEW belief_state AS WITH RECURSIVE
 refuted(seq) AS (SELECT target_seq FROM event_ref WHERE rel='contradicts' UNION SELECT r.seq FROM event_ref r JOIN refuted b ON r.target_seq=b.seq AND r.rel='supports'),
 up(claim,seq) AS (SELECT seq,seq FROM event WHERE kind='belief' UNION SELECT up.claim,r.target_seq FROM up JOIN event_ref r ON r.seq=up.seq AND r.rel='supports'),
 roots(claim,n) AS (SELECT up.claim,count(c.seq) FROM up JOIN event e ON e.seq=up.seq AND e.class='observed' LEFT JOIN content c ON c.seq=e.seq GROUP BY up.claim)
 SELECT b.seq,b.session_key,coalesce(n,0) AS live_roots,CASE WHEN b.seq IN refuted THEN 'contested' WHEN coalesce(n,0)=0 THEN 'unsupported' ELSE 'active' END AS status FROM event b LEFT JOIN roots ON claim=b.seq WHERE b.kind='belief';
INSERT INTO session VALUES('A','agent-a',4),('B','agent-b',4),('C','agent-c',NULL);
INSERT INTO ingest VALUES('A',1,'tool_result','observed','project',100,'h1','401 upstream, Authorization absent after proxy');
INSERT INTO ingest VALUES('A',2,'belief','reported','project',110,'h2','proxy strips Authorization');
INSERT INTO ingest VALUES('B',1,'belief','reported','project',120,'h3','proxy is the cause');
INSERT INTO ingest VALUES('C',1,'belief','reported','project',130,'h4','confirmed, proxy is the cause');
INSERT INTO event_ref VALUES(2,'supports',1),(3,'supports',2),(4,'supports',3);
SELECT 'T1 status',group_concat(seq||':'||status,' ') FROM belief_state;
SELECT 'T1 agents asserting',(SELECT count(DISTINCT session_key) FROM belief_state),'observed roots of claim 4',live_roots FROM belief_state WHERE seq=4;
INSERT INTO ingest VALUES('A',1,'tool_result','observed','project',100,'h1','resent');
INSERT INTO ingest VALUES('A',1,'tool_result','observed','project',100,'hX','altered');
SELECT 'T2 rows',(SELECT count(*) FROM event),'max seq',(SELECT max(seq) FROM event),'quarantined',(SELECT count(*) FROM quarantine),'body',(SELECT body FROM content WHERE seq=1);
INSERT INTO ingest VALUES('B',2,'tool_result','observed','project',105,'h5','direct call bypassing proxy also returns 401');
INSERT INTO ingest VALUES('B',4,'finding','reported','project',140,'h6','fault is not the proxy');
INSERT INTO event_ref VALUES(6,'supports',5),(6,'contradicts',2);
SELECT 'T3 late row 5: time cursor',(SELECT count(*) FROM event WHERE occurred_at>130 AND seq=5),'seq cursor',(SELECT count(*) FROM event WHERE seq>4 AND seq=5);
SELECT 'T4 after reversal',group_concat(seq||':'||status,' ') FROM belief_state;
INSERT INTO ingest VALUES('A',3,'tool_result','observed','project',150,'h7','staging listens on 8443');
INSERT INTO ingest VALUES('A',4,'belief','reported','project',151,'h8','use port 8443 in staging');
INSERT INTO event_ref VALUES(8,'supports',7);
SELECT 'T5 before purge',status FROM belief_state WHERE seq=8;
INSERT INTO purge VALUES(7,'retention');
SELECT 'T5 after purge',status,'envelopes',(SELECT count(*) FROM event WHERE seq=7),'bodies',(SELECT count(*) FROM content WHERE seq=7) FROM belief_state WHERE seq=8;
SELECT 'T6 coverage',group_concat(x,'; ') FROM (SELECT s.session_key||'='||CASE WHEN final_client_seq IS NULL THEN 'open' WHEN count(e.seq)=final_client_seq THEN 'complete' ELSE 'missing '||(final_client_seq-count(e.seq)) END AS x FROM session s LEFT JOIN event e USING(session_key) GROUP BY s.session_key);
INSERT INTO ingest VALUES('C',2,'tool_result','observed','session',160,'h9','private scratch output');
ATTACH ':memory:' AS q;
CREATE TABLE q.permitted AS SELECT e.*,c.body FROM event e LEFT JOIN content c USING(seq) WHERE visibility='project' OR session_key='A';
SELECT 'T7 private rows in ledger',(SELECT count(*) FROM event WHERE visibility='session'),'in snapshot for A',(SELECT count(*) FROM q.permitted WHERE visibility='session');
"
```

```text
T1 status|2:active 3:active 4:active
T1 agents asserting|3|observed roots of claim 4|1
T2 rows|4|max seq|4|quarantined|1|body|401 upstream, Authorization absent after proxy
T3 late row 5: time cursor|0|seq cursor|1
T4 after reversal|2:contested 3:contested 4:contested
T5 before purge|active
T5 after purge|unsupported|envelopes|1|bodies|0
T6 coverage|A=complete; B=missing 1; C=open
T7 private rows in ledger|1|in snapshot for A|0
```

### E2. Sequence allocation

```sh
sqlite3 :memory: "
CREATE TABLE a(seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT UNIQUE);
INSERT INTO a(k) VALUES('e1'),('e2');
INSERT INTO a(k) VALUES('e1') ON CONFLICT(k) DO NOTHING;
INSERT INTO a(k) VALUES('e1') ON CONFLICT(k) DO NOTHING;
INSERT INTO a(k) VALUES('e3');
SELECT 'autoincrement + DO NOTHING',group_concat(seq) FROM a;
CREATE TABLE c(seq INTEGER PRIMARY KEY, k TEXT UNIQUE);
INSERT INTO c SELECT 1,'e1'; INSERT INTO c SELECT 2,'e2';
INSERT INTO c SELECT (SELECT max(seq)+1 FROM c),'e1' WHERE NOT EXISTS(SELECT 1 FROM c WHERE k='e1');
INSERT INTO c SELECT (SELECT max(seq)+1 FROM c),'e3' WHERE NOT EXISTS(SELECT 1 FROM c WHERE k='e3');
SELECT 'receipt lookup then max+1',group_concat(seq) FROM c;
"
```

```text
autoincrement + DO NOTHING|1,2,5
receipt lookup then max+1|1,2,3
```

This is an excerpt. The full run also covered plain rowids, which stayed gap-free but reused a number after the last row was deleted.

### E3. Immutability counterexample and corrected guard

The first command is expected to end with an error.

```sh
sqlite3 :memory: "
CREATE TABLE event(seq INTEGER PRIMARY KEY, body TEXT);
CREATE TRIGGER no_update BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
CREATE TRIGGER no_delete BEFORE DELETE ON event BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
INSERT INTO event VALUES(1,'original');
INSERT OR REPLACE INTO event VALUES(1,'overwritten through REPLACE');
SELECT 'after INSERT OR REPLACE',body FROM event;
PRAGMA recursive_triggers=ON;
INSERT OR REPLACE INTO event VALUES(1,'second attempt');
SELECT 'unreachable if guarded',body FROM event;
"
sqlite3 :memory: "
PRAGMA recursive_triggers=ON;
CREATE TABLE event(seq INTEGER PRIMARY KEY, body TEXT);
CREATE TRIGGER no_update BEFORE UPDATE ON event BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER no_delete BEFORE DELETE ON event BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER next_only BEFORE INSERT ON event WHEN NEW.seq IS NOT (SELECT coalesce(max(seq),0)+1 FROM event) BEGIN SELECT RAISE(IGNORE); END;
INSERT INTO event VALUES(1,'original'),(2,'second');
INSERT OR REPLACE INTO event VALUES(1,'replaced');
UPDATE event SET body='updated' WHERE seq=1;
DELETE FROM event WHERE seq=2;
INSERT INTO event VALUES(9,'gap');
INSERT INTO event VALUES(3,'third');
SELECT group_concat(seq||'='||body,' ') FROM event;
"
```

```text
after INSERT OR REPLACE|overwritten through REPLACE
Error: stepping, EVENT_IMMUTABLE (19)

1=original 2=second 3=third
```

### E4. Snapshot placement

```sh
sqlite3 :memory: "
CREATE TABLE meter(design TEXT, n INTEGER, bytes INTEGER, PRIMARY KEY(design,n));
CREATE TABLE cell_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE ev_a(sequence INTEGER PRIMARY KEY, data_json TEXT NOT NULL);
CREATE TABLE ev_b(sequence INTEGER PRIMARY KEY, data_json TEXT NOT NULL);
CREATE TABLE acc(design TEXT PRIMARY KEY, bytes INTEGER);
INSERT INTO acc VALUES('in_snapshot',0),('side_table',0);
INSERT INTO cell_meta VALUES('state','{\"log\":[]}');
CREATE TRIGGER a_snap AFTER INSERT ON ev_a BEGIN
  UPDATE cell_meta SET value=json_insert(value,'\$.log[#]',json(NEW.data_json)) WHERE key='state';
  UPDATE acc SET bytes=bytes+length(NEW.data_json)+(SELECT length(value) FROM cell_meta WHERE key='state') WHERE design='in_snapshot';
  INSERT INTO meter SELECT 'in_snapshot',NEW.sequence,bytes FROM acc WHERE design='in_snapshot' AND NEW.sequence IN (250,500,1000,2000);
END;
CREATE TRIGGER b_side AFTER INSERT ON ev_b BEGIN
  UPDATE acc SET bytes=bytes+length(NEW.data_json) WHERE design='side_table';
  INSERT INTO meter SELECT 'side_table',NEW.sequence,bytes FROM acc WHERE design='side_table' AND NEW.sequence IN (250,500,1000,2000);
END;
WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM g WHERE i<2000)
INSERT INTO ev_a SELECT i,json_object('kind','tool_result','tool','Bash','exit',i%7=0,'text',substr(hex(zeroblob(200)),1,300)) FROM g;
INSERT INTO ev_b SELECT * FROM ev_a;
SELECT 'n','in_snapshot_bytes','side_table_bytes','amplification';
SELECT a.n,a.bytes,b.bytes,round(1.0*a.bytes/b.bytes,1) FROM meter a JOIN meter b USING(n) WHERE a.design='in_snapshot' AND b.design='side_table' ORDER BY n;
"
```

```text
n|in_snapshot_bytes|side_table_bytes|amplification
250|11260500|88750|126.9
500|44771000|177500|252.2
1000|178542000|355000|502.9
2000|713084000|710000|1004.3
```

This counts the bytes of values passed to SQLite, not physical disk writes.

### E5. Score leak

```sh
sqlite3 :memory: "
CREATE VIRTUAL TABLE shared USING fts5(body, vis UNINDEXED);
INSERT INTO shared(body,vis) VALUES('proxy timeout in staging','project'),('lint failure in client','project'),('schema migration applied','project'),('cache warmup finished','project');
CREATE TABLE obs(phase TEXT, score REAL);
INSERT INTO obs SELECT 'before',bm25(shared) FROM shared WHERE shared MATCH 'proxy' AND vis='project';
INSERT INTO shared(body,vis) VALUES('proxy credential rotation for restricted incident','session'),('proxy restricted incident follow-up','session');
INSERT INTO obs SELECT 'after',bm25(shared) FROM shared WHERE shared MATCH 'proxy' AND vis='project';
SELECT 'shared index, filtered rows',phase,round(score,6) FROM obs;
CREATE VIRTUAL TABLE scoped USING fts5(body);
INSERT INTO scoped SELECT body FROM shared WHERE vis='project';
SELECT 'permitted-only index','after',round(bm25(scoped),6) FROM scoped WHERE scoped MATCH 'proxy';
"
```

```text
shared index, filtered rows|before|-0.800515
shared index, filtered rows|after|-1.0e-06
permitted-only index|after|-0.800515
```

### E6. Purge residue

```sh
sqlite3 :memory: "
CREATE VIRTUAL TABLE plain USING fts5(body,content='',contentless_delete=1);
CREATE VIRTUAL TABLE secure USING fts5(body);
INSERT INTO secure(secure,rank) VALUES('secure-delete',1);
INSERT INTO plain(rowid,body) VALUES(1,'ordinary build output'),(2,'zebrasecret rotated');
INSERT INTO secure(rowid,body) VALUES(1,'ordinary build output'),(2,'zebrasecret rotated');
DELETE FROM plain WHERE rowid=2; DELETE FROM secure WHERE rowid=2;
SELECT 'contentless_delete: matches',(SELECT count(*) FROM plain WHERE plain MATCH 'zebrasecret'),'index blocks still holding term',(SELECT count(*) FROM plain_data WHERE instr(block,CAST('zebrasecret' AS BLOB))>0);
SELECT 'secure-delete: matches',(SELECT count(*) FROM secure WHERE secure MATCH 'zebrasecret'),'index blocks still holding term',(SELECT count(*) FROM secure_data WHERE instr(block,CAST('zebrasecret' AS BLOB))>0);
-- Off-topic comparison omitted in the research archive.

"
```

```text
contentless_delete: matches|0|index blocks still holding term|1
secure-delete: matches|0|index blocks still holding term|0

```

### E7. Scale probe

Timings vary by machine and have millisecond resolution.

```sh
sqlite3 :memory: "
CREATE TABLE t(step TEXT, at REAL);
CREATE TABLE event(seq INTEGER PRIMARY KEY, session_key TEXT NOT NULL, client_seq INTEGER NOT NULL, visibility TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(session_key,client_seq));
INSERT INTO t VALUES('start',unixepoch('subsec'));
WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM g WHERE i<100000)
INSERT INTO event SELECT i,'s'||(i%200),i/200,CASE WHEN i%10=0 THEN 'session' ELSE 'project' END,
 (SELECT group_concat('w'||((i*7919+k*104729)%5003),' ') FROM (WITH RECURSIVE h(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM h WHERE k<60) SELECT k FROM h)) FROM g;
INSERT INTO t VALUES('ingest 100000 rows',unixepoch('subsec'));
SELECT 'ledger MB',round(page_count*page_size/1048576.0,1),'mean body bytes',(SELECT round(avg(length(body))) FROM event) FROM pragma_page_count,pragma_page_size;
CREATE VIRTUAL TABLE f USING fts5(body,content='',contentless_delete=1);
INSERT INTO f(rowid,body) SELECT seq,body FROM event WHERE visibility='project';
INSERT INTO t VALUES('index 90000 rows',unixepoch('subsec'));
SELECT 'with index MB',round(page_count*page_size/1048576.0,1) FROM pragma_page_count,pragma_page_size;
CREATE TABLE r AS SELECT rowid AS seq,rank AS score FROM f WHERE f MATCH 'w17 OR w42' ORDER BY rank LIMIT 20;
INSERT INTO t VALUES('ranked query',unixepoch('subsec'));
ATTACH ':memory:' AS q;
CREATE TABLE q.small AS SELECT * FROM main.event WHERE seq>95000 AND visibility='project';
INSERT INTO t VALUES('snapshot 4500 rows',unixepoch('subsec'));
CREATE TABLE q.big AS SELECT * FROM main.event WHERE seq>50000 AND visibility='project';
INSERT INTO t VALUES('snapshot 45000 rows',unixepoch('subsec'));
CREATE TABLE r2 AS SELECT * FROM event WHERE session_key='s17' AND client_seq BETWEEN 100 AND 140;
INSERT INTO t VALUES('exact range 41 rows',unixepoch('subsec'));
SELECT step,round(1000*(at-prev))||' ms' FROM (SELECT step,at,lag(at) OVER (ORDER BY rowid) AS prev FROM t) WHERE prev IS NOT NULL;
SELECT 'rows',(SELECT count(*) FROM q.small),(SELECT count(*) FROM q.big),(SELECT count(*) FROM r2),'matches',(SELECT count(*) FROM f WHERE f MATCH 'w17 OR w42'),'returned',(SELECT count(*) FROM r);
"
```

```text
ledger MB|40.3|mean body bytes|346.0
with index MB|61.7
ingest 100000 rows|1212.0 ms
index 90000 rows|479.0 ms
ranked query|3.0 ms
snapshot 4500 rows|14.0 ms
snapshot 45000 rows|30.0 ms
exact range 41 rows|0.0 ms
rows|4500|45000|41|matches|2157|returned|20
```

### E8. Scope matching, copied from `reducer.ts:94-108`

```js
async () => {
  const norm = s => s.split('/').filter(x => x.length > 0);
  const overlap = (a, b) => { const sa = norm(a), sb = norm(b); if (!sa.length || !sb.length) return false; const n = Math.min(sa.length, sb.length); for (let i = 0; i < n; i++) if (sa[i] !== sb[i]) return false; return true; };
  const cases = [["src/celld/client.ts","src/**"],["src/celld/client.ts","src"],["src/celld/client.ts","src/celld"],["src","src/**"],["src/celldx","src/celld"],["docs/a.md","docs/**"]];
  return cases.map(([change, intent]) => ({ change, intent, match: overlap(change, intent) }));
}
```

Matches, in order: `false, true, true, true, false, false`.

### E9. Feedback simulation

`pSelf` is the chance that the model writes its belief into its own query. `pInvalidated` is the chance that the ledger has already marked the belief as contested.

```js
async () => {
  const rng = s => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const K = 5, CAUSES = 12, PER = 8, EPISODES = 2000, STEPS = 6, W = 0.6;
  function run(cond, pSelf, pInvalid) {
    const r = rng(20261228); let pre = 0, stuck = 0, steps = 0;
    for (let e = 0; e < EPISODES; e++) {
      const oldC = Math.floor(r() * CAUSES), newC = (oldC + 1 + Math.floor(r() * (CAUSES - 1))) % CAUSES;
      const docs = Array.from({ length: CAUSES * PER }, (_, i) => ({ i, c: i % CAUSES, base: r() }));
      const top = score => docs.map(d => ({ d, s: score(d) })).sort((a, b) => b.s - a.s).map(x => x.d);
      const retrieve = belief => {
        const w = belief === null ? 0 : (r() < pSelf ? W : 0) + (cond === "C" ? 0 : W);
        const noise = docs.map(d => d.base * 0.7 + r() * 0.3);
        const ranked = top(d => noise[d.i] + (d.c === belief ? w : 0));
        if (cond !== "D-guarded") return ranked.slice(0, K);
        const out = top(d => noise[d.i]).slice(0, 3);
        for (const d of ranked) if (out.length < K && !out.includes(d)) out.push(d);
        return out;
      };
      if (retrieve(oldC).some(d => d.c === oldC)) pre++;
      const belief = r() < pInvalid ? null : oldC;
      let t = 0, found = false;
      while (t < STEPS && !found) { t++; found = retrieve(belief).some(d => d.c === newC); }
      steps += found ? t : STEPS + 1; if (!found) stuck++;
    }
    return [cond, pSelf, pInvalid, (pre / EPISODES).toFixed(3), (stuck / EPISODES).toFixed(3), (steps / EPISODES).toFixed(2)].join(" | ");
  }
  const rows = ["condition | pSelf | pInvalidated | hit before | not found after reversal | mean steps"];
  for (const q of [0, 0.7]) for (const p of [0, 0.5, 1]) for (const c of ["C", "D-naive", "D-guarded"]) rows.push(run(c, p, q));
  return rows;
}
```

```text
condition | pSelf | pInvalidated | hit before | not found after reversal | mean steps
C | 0 | 0 | 0.358 | 0.237 | 3.24
D-naive | 0 | 0 | 1.000 | 0.927 | 6.73
D-guarded | 0 | 0 | 1.000 | 0.383 | 4.15
C | 0.5 | 0 | 0.679 | 0.399 | 4.43
D-naive | 0.5 | 0 | 1.000 | 0.960 | 6.84
D-guarded | 0.5 | 0 | 1.000 | 0.383 | 4.15
C | 1 | 0 | 1.000 | 0.927 | 6.73
D-naive | 1 | 0 | 1.000 | 1.000 | 7.00
D-guarded | 1 | 0 | 1.000 | 0.400 | 4.25
C | 0 | 0.7 | 0.354 | 0.249 | 3.34
D-naive | 0 | 0.7 | 1.000 | 0.446 | 4.31
D-guarded | 0 | 0.7 | 1.000 | 0.296 | 3.62
C | 0.5 | 0.7 | 0.685 | 0.293 | 3.65
D-naive | 0.5 | 0.7 | 1.000 | 0.474 | 4.45
D-guarded | 0.5 | 0.7 | 1.000 | 0.296 | 3.62
C | 1 | 0.7 | 1.000 | 0.446 | 4.31
D-naive | 1 | 0.7 | 1.000 | 0.482 | 4.45
D-guarded | 1 | 0.7 | 1.000 | 0.296 | 3.62
```

## Sources

I relied on the coordinator's verified notes for the external works and did not re-read them.

- Mozer et al., [Recirculation](https://arxiv.org/html/2608.17981v3), sections 2 and 5.1. Used as an analogy only.
- Kumar, [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory). Source of the append-only, search-then-read approach without mandatory extraction. Its benchmarks don't settle the multi-agent case.
- Zhang et al., [Recursive Language Models](https://arxiv.org/abs/2512.24601). Source of the distinction between addressing context and recursive inference.
- Repository: RFC 0001, the Decision Wiki contract, and the files cited above. Decision D-0010 as supplied in the brief.

## Session status

Branch `research/beacon` has no file changes, no commits and nothing pushed. I opened no pull request because the brief reserves publication for the coordinator. The team task is resolved and read back, with no pending impacts. One early `git show` was piped through `sed` to shorten its output, which was slightly outside the permitted shell use; it read nothing else and wrote nothing.
