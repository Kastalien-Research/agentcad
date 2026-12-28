# Cascade — can feedback beat an agent that reads the same log?

**Proposed decision.** Build the experiment around immutable references first. Keep automatic ranking in shadow until it beats an agent that can rewrite its own queries from the same evidence. In our synthetic noisy test, explicitly rewriting the query found the required evidence and tool in **567/800** attempts. Automatically reserving one result for the original query and conditioning the other found **462/800**. Combining rewriting and feedback tied rewriting. No model or production client ran in this test.

The engineering target is a correct, independently checkable first action after an interruption, with fewer unnecessary calls, at lower total cost per verified success. An agent must also abandon a useful prior when reality changes. The hard comparison is **C vs D**. C sees exactly the same working state as D. D also uses it to change the candidate evidence and capabilities available **before the next inference**. If D only beats a deliberately literal lookup, ship the lookup and references.

## What would be built

One private, opt-in **project history** for consenting agents across hosts, independently started sessions and worktrees. A coding agent need not collaborate, claim a problem, join a conversation or generate facts for another agent to benefit. The boundary is the enrolled project and the sharing policy for each observation. The log retains permitted noisy observations and failed attempts. A graph, digest or index can be rebuilt or discarded. An event proves what its source observed at a boundary. It says nothing by itself about world truth or which bytes reached a model.

Three separate paths have distinct authority.

1. The recorder appends permitted observations, exact admitted bytes or explicit omissions. The recorder never blocks a real action on success of a memory write.
2. A reader assembles authorized evidence by reference. A reducer may suggest scoped interpretations and rank read operations. It cannot grant permissions, issue calls, alter canonical facts, acknowledge impacts or mark decisions delivered.
3. The existing clients, Hub and Decision Wiki continue to govern actual action, collaboration and policy. No memory state can authorize an edit.

Following [Kumar's event-access approach](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory), let an agent find sessions, search, inspect ranges and run bounded read-only SQL without preselecting important facts. Following [Recursive Language Models](https://arxiv.org/abs/2512.24601), keep large context outside the prompt and give the agent small, composable ways to inspect it. No recursive inference is necessary. [Mozer et al. §§2 and 5.1](https://arxiv.org/html/2608.17981v3) motivate a controlled comparison of feedback destinations. This implements an analogy in a harness with frozen weights, without access to neural activations. These references come from the study brief. They do not establish effectiveness here.

## Existing integration constraints

Source anchors below are relative to main `8f95a1f` unless specified. Implementation is proposed.

- `plugins/agentcad-impact/project.mjs:23–64,94–143` stores the project run, workspace and host/session mapping in SQLite. Rename `01d74ce`, `plugins/unicomplex-impact/project.mjs:23–118,122–150,180–229`, switches to a Git-common-directory UUID or directory marker with private legacy attachment. Resumes reuse a mapping. Explicit bindings and child agents bypass automatic enrollment. A checkout marker, cwd, agent ID or run ID alone cannot authenticate a reader.
- `01d74ce:plugins/unicomplex-impact/.mcp.json` and `docs/reference/server.md` use **/mcp for client tools** and **/mcp/modern for impact polling**. `src/http/modern-mcp.ts:22–53` constructs a fresh runtime per tool request. `src/server-factory.ts:232–301,365–366,496–555` builds the regular runtime, static tools and resource templates. The default storage project is no per-caller enrollment. Never use `tb.vars`, a transport session or mutable global catalog for durable state.
- `src/code-mode/search-tool.ts:84–131` exposes frozen catalog data. `src/code-mode/execute-tool.ts:342–348` records dispatch after successful unwrap. This misses failures and calls outside the gateway. The optional modern dispatch trace logs arguments and results. Do not enable or ingest that trace. `src/http/hub-http.ts:64–69` explicitly bypasses membership for observer endpoints. Keep memory out of these endpoints, SSE, logs, dashboards and evaluated JS.
- `src/celld/contracts.ts:74–89` supplies durable event identities. `src/celld/routed-handler.ts:158–193` permits rebroadcast and checks membership before paging. Consume authorized journal pages, never rely on SSE as a record. Filesystem workspaces lack this equivalent stream.
- `01d74ce:plugins/unicomplex-impact/wiki-engine.mjs:23–31,55–78` serializes wiki writes on the enrollment database and resets wiki delivery after compaction. A different memory database and separate hook budget prevent lock coupling.

### Host contract and permission boundary

Offer a **separate local stdio MCP adapter** packaged beside the wiki adapter, backed by a shared project SQLite file. Add two tools, `memory_read` and `memory_hypothesis`, and resource templates only on this optional adapter. Keep the Hub's two-tool and static discovery contract intact. A managed launcher can call the same library outside MCP. There is no new listening socket on a laptop.

At explicit enrollment, a trusted owner binds the verified private enrollment row, canonical checkout metadata, allowed source classes, sharing audiences, purpose, retention and policy version. Bind each host invocation to an enrolled principal and random session instance over a launcher-owned pipe. Verify caller out of band. An MCP caller cannot set its principal, capture source, project path, role or author. Forks and child agents get fresh restricted bindings, or no access. A copied UUID, changed root or URL, unbound explicit binding, missing host identity, ambiguous reuse after a reset or unenrolled checkout yields disabled capture. An observed host session ID is a correlation label. A new session has a fresh stream and can query old references subject to current permission.

Local mode is a **single trusted OS account**. Same-account agents with unrestricted shell access can bypass file-level API checks. Only enable sharing there if the owner accepts that all those agents can read the admitted history. Use private state directories (0700, files 0600, reject symlinks and owner mismatches), outside Git and agent write roots. Where isolation is required, run the collector and reader under a separate protected identity with enforced filesystem isolation. Otherwise fail closed. Multi-device or mutually untrusted deployments require a separate authenticated authority with existing transport security, server-validated subject, device, project membership, per-stream grants, revocation and policy epochs. Never expose the local Hub as that authority. Choose one authority per project. Remote clients send only approved envelopes via bounded outbox and read online. No offline cache of another principal's content, no automatic remote mirroring or local fallback.

Capture an opt-in adapter's own operations, approved typed action/result pairs, diagnostics, artifact fragments, explicit public conclusions, tool availability and errors. For celld, use a dedicated authorized cursor unrelated to impact delivery. Filter at the trusted source before crossing a trust boundary. If only unfiltered foreign journal pages are available, disable that import. For a filesystem backend or disconnected client show observed boundaries only. Unknown tools default to an omission reason with no raw input. Never consume hidden reasoning, whole transcripts, wiki bodies, secret-bearing environment, credentials, private paths, unreviewed shell payloads, raw tool JS or arbitrary files. Permit exact bodies only for positive schema/field allowlists and source policies. Apply limits and redaction before persistence, spool, dedupe digest, indexing or outbound transport. On uncertainty discard the field and record coverage loss. Preserve safe failures and disagreement.

A native adapter with no hooks can **pull** records and get conditioned results upon calling the tool. A startup hook can offer a small orientation when verified. Neither proves automatic pre-inference feedback. A full harness must observe the request boundary, available capability schemas, allowed outputs and final assembled input. Log offered, included and independently observed receipts separately. Mark a missing boundary unknown. Disabled hooks, a server-only integration and unobserved compact/resume cannot count as C or D trials. Never use a memory wakeup to impersonate a targeted impact.

## Storage, replay and access

One SQLite file per verified authority and project in a dedicated private directory. Require tested SQLite with FTS5, WAL, FULL synchronous writes, foreign keys, local locking and bounded busy retry. A single remote writer owns its own disk, never a shared network file. Use the following initial schema. Times are server UTC milliseconds. All IDs except internal sequences are random opaque identifiers or locally scoped source IDs.

```sql
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
CREATE TABLE policy(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 project TEXT UNIQUE NOT NULL, epoch INTEGER NOT NULL, schema_v INTEGER NOT NULL);
CREATE TABLE grants(
 subject TEXT, audience TEXT, verb TEXT, until_ms INTEGER NOT NULL,
 PRIMARY KEY(subject,audience,verb)) WITHOUT ROWID;
CREATE TABLE streams(
 sid TEXT PRIMARY KEY NOT NULL, issuer TEXT NOT NULL, host TEXT NOT NULL,
 instance TEXT NOT NULL, actor TEXT NOT NULL, audience TEXT NOT NULL,
 source TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
 UNIQUE(issuer,host,instance,source,audience));
CREATE TABLE events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, eid TEXT UNIQUE NOT NULL,
 sid TEXT NOT NULL REFERENCES streams, position INTEGER NOT NULL,
 nonce TEXT NOT NULL, fingerprint BLOB NOT NULL,
 acquired_ms INTEGER NOT NULL, observed_ms INTEGER, expires_ms INTEGER NOT NULL,
 turn_id TEXT, invocation TEXT, facet TEXT NOT NULL, scope TEXT NOT NULL,
 capture TEXT NOT NULL CHECK(capture IN ('exact','redacted','metadata','gap')),
 encoding TEXT, byte_count INTEGER NOT NULL, policy_v INTEGER NOT NULL,
 UNIQUE(sid,position), UNIQUE(sid,nonce));
CREATE INDEX event_slice ON events(sid,turn_id,seq);
CREATE INDEX event_scope ON events(scope,facet,seq);
CREATE INDEX event_expiry ON events(expires_ms);
CREATE TABLE chunks(
 eid TEXT REFERENCES events(eid), part INTEGER, data BLOB NOT NULL,
 CHECK(length(data)<=65536), PRIMARY KEY(eid,part)) WITHOUT ROWID;
CREATE TABLE links(
 eid TEXT REFERENCES events(eid), role TEXT, to_eid TEXT REFERENCES events(eid),
 PRIMARY KEY(eid,role,to_eid)) WITHOUT ROWID;
CREATE INDEX inbound ON links(to_eid,role,eid);
CREATE TABLE erased(eid TEXT PRIMARY KEY NOT NULL REFERENCES events(eid),
 at_ms INTEGER NOT NULL, reason TEXT NOT NULL);
CREATE TABLE views(token TEXT PRIMARY KEY NOT NULL, subject TEXT NOT NULL,
 epoch INTEGER NOT NULL, fence INTEGER NOT NULL, until_ms INTEGER NOT NULL,
 filter BLOB NOT NULL, engine_v INTEGER NOT NULL);
```

The writer alone controls SQL and insert privileges. Canonical data consists of streams, admitted events, chunks and source-declared references. Derived joins and hypotheses never modify evidence. Separate producer instances per concurrent writer. Assign stable invocation and phase IDs at the interception boundary. A callback without a stable identifier gets a new ID and a `possible_duplicate` marker, never invented exactly-once semantics. Distinct tools can report the same action. Keep both observations and correlate by invocation or mark them unrelated. Preserve provenance, source clocks, commit order, branch/tree or dirty snapshot, environment version and confidence in capture. An unverified timestamp cannot establish causality.

```text
accept(envelope, authenticatedBinding):
  verify source, current grant, schema/version, lengths and admitted content
  canonical = stable envelope fields + exact admitted bytes + permitted links
  BEGIN IMMEDIATE
  revalidate epoch and expiry
  if (sid,nonce) exists:
      same canonical fingerprint -> return original receipt after COMMIT
      otherwise -> rollback KEY_REUSED
  require position == cursor + 1 else rollback GAP and request replay
  insert events + all chunks + authorized same-audience links to prior records
  advance cursor, COMMIT, then acknowledge
```

Use a stable local fingerprint over admitted data, excluding transport clocks. On lost acknowledgement retry the identical envelope. For journal polling, commit the page and its source watermark together, including filtered positions via an internal cursor. Record known unavailable intervals as authenticated gap events and mark unknown tail completeness separately. A missing completion stays indeterminate until reconciled. A memory retry never retries its underlying action. Persist approved envelopes in a bounded, permission-checked outbox if offline. Exhaustion drops content and emits a loss marker when possible. Hard unobserved crashes remain possible. On stale policy discard the spool and request permitted replay. Gap, unresolved result or clock ambiguity suspends affected feedback.

Use immutable addresses `ucmem://<project>/events/<eid>` and half-open byte ranges on admitted payloads, never a filesystem URI. Return bytes as base64 when arbitrary offsets can split UTF-8. Each response contains the reference, capture class, admitted byte length, requested/returned interval, integrity check, coverage and explicit continuation. A redacted range is exact **only for the redacted representation**. Reject negative, overflowing and out-of-bounds offsets. Validate references before dereferencing and hide denied, missing and erased IDs behind one unavailable response.

A view token binds the subject, policy epoch, expiry, fence, filters, engine version and page order. It confers no rights. Check authorization on every read, hop, rank, page, cache hit and immediately before serializing. Resolve records with `seq <= fence` and current grants, excluding expired and erased content. Fail stale on policy change or expiry, including pinned views and dependent hints. Use dense ordinals in visible projections. Never leak hidden hits via totals, excerpts, linked hypotheses, global sequence gaps or shared ranking statistics. Restrict references to same-audience records unless separately authorized and fully visible. For revocation, deny first, advance epoch, invalidate materializations, stop outstanding sends and purge derived rows, spool and chunks. Retain only authorized minimal tombstones for replay protection. Delete identifying metadata too when required, retiring stream IDs and rejecting stale submissions. Cover WAL, old files and backups under a declared purge deadline and restore-time suppression list. Prior recipients cannot unsee content.

Proposed starting budgets are 30 days or 1 GiB per project, whichever comes first, 8 MiB per admitted event and 16 MiB spool. At 5,000 events/day and 2 KiB/event, 30 days of bodies alone are about 293 MiB before indexes, WAL and metadata. Reject oversize with a coverage notice. Do not silently truncate records. Keep temporary views in memory and rebuild on version changes. Use an owner-reviewed purge policy before collection.

### Read surface

`memory_read({op,...})` returns `{view,items,next,coverage,spent,warnings}`. One call gets one bounded page. Resource templates for event ranges and scope state share its authorization and output limits. No automatic host attachment is assumed.

| Operation | Inputs and contract |
|---|---|
| describe / open | Return supported boundaries, allowed sources, gaps and limits. Open a filtered view by scope, time, kind or session. Default 60-second lease. |
| sessions / turns / range | Enumerate visible sessions and turns, ordered by visible commit ordinal. Seek by opaque continuation. Never imply an omitted turn was empty. |
| search | Literal terms over authorized FTS5 events with optional scope and facet. Return snippets, references and match details. Exact-address lookup bypasses reranking. |
| bytes / follow | Handle plus half-open range, or handles plus allowlisted relation and direction. Resolve within the view, deduplicate, detect cycles, stop on budget or missing links. |
| sql | One parameterized SELECT over projected sessions, turns, events and links, returning visible IDs and cells. Content access uses bytes. |
| state / discover / prepare | Read cited competing hypotheses, available operations or a bounded evidence plus discovery packet. Return the unchanged raw route on request. |
| trace | Authorized experiment receipt with view, reducer/catalog version, candidate IDs, ranks, reason codes, exposure and outcome links. No reasoning trace or executable output. |

Build a bounded **authorized projection before search**. For v1 select at most 20,000 records or 32 MiB per view. Ask for narrower filters on overflow. FTS5 and SQL operate on fresh authorized materializations, never shared statistics followed by row filtering. Cache by subject, epoch, fence, filters, earliest expiry and schema. No implicit query widening. Execute SQL in a separate disposable process with no file, network, extension or ledger access. Use memory-only temp storage, one prepared statement, bound values, query-only, a default-deny SQLite authorizer allowing visible reads and a small list of safe functions, and runtime limits. Reject attach, pragma, virtual tables, schema access, DDL, recursive queries and arbitrary functions. Cap execution at 100 ms, 64 MiB process working data and 64 rows/16 KiB returned. Kill on overrun. If isolation is unavailable expose only typed operations.

Default agent exploration permits two hops, fan-out four, 12 objects, 32 KiB decoded across calls and 1,200 assembled tokens. Track all counters server-side per request chain, charging retries. Stop with explicit remaining references. Recursive model delegation is off. An optional authorized child must have narrower grants and share the parent budget. A link cannot trigger external fetch or execution.

## How higher-level interpretation can influence a later request

`memory_hypothesis({nonce,scope,key,revision,action,label,terms,support,conflict,expires,disproveIf})` appends a public, provisional claim, challenge, withdrawal or replacement. Require one mutation, a current view, write grant, explicit allowed scope and existing references. Claims are bounded structured assertions, never reasoning transcripts. Pointers to a claim or a retrieval receipt cannot count as new evidence. Only a verified adapter can publish an observed outcome. Require stable scope keys over project, component, environment, dependency revision and branch/tree compatibility. Looser project-wide queries remain available for raw historical comparisons.

A claim revision names one writer's previous event. Reject stale replacement with a fresh view. Preserve simultaneous independent authors as separate alternatives. Recompute each visible projection from the append stream at the query fence. A derived index can accelerate this only through a verified high-water mark. With lag, fold the missing suffix or return raw results.

```text
state(scope, boundary):
  retain compatible, visible, unexpired claims at the preceding boundary
  group supporting observations by verified original causal source
  ignore echoes, retrieved hints, correlated copies and unauthenticated claims
  mark conflicting alternatives disputed
  apply typed disproof, invalidations and supersessions before scoring
  enable routing only on one surviving alternative, two independent
    observations, complete coverage and no unresolved contrary evidence
  otherwise return alternatives, cited conflicts and zero weight
```

Allow only versioned, audited rules to turn a diagnostic into support or disproof, e.g. the same component and environment, an independently observed assertion and a reproduced result. Distinguish source independence from agent count. Repeated aliases, mirrored journal messages and rerunning a cached command have one origin. Unknown provenance supplies no vote. The author can withdraw its own claim. An untrusted statement cannot erase another author's evidence. A typed counterexample or invalidated dependency suppresses routing immediately. An ambiguous challenge causes abstention. A replacement requires fresh cited support. Never reactivate a refuted claim from replay or expiry of its counterexample. Invalidation is persistent for that revision. Policy removals, branch changes, relevant gaps and expired dependencies flush affected projections and require revalidation. A new reader who cannot see all evidence receives no derived content from it.

At request t, freeze the authorized capability inventory and the observable query before constructing the packet. Incorporate observations and eligible interpretations through t−1, including fresh contradictions. Capture the consented result of t only for subsequent boundaries. If an epoch or scoped evidence version changes before inclusion, rebuild once or abstain. Revalidate any consequential action independently against present conditions.

- **C** receives a small cited state packet, visible conflicts, raw query results and baseline operation choices. C may use the state to formulate its query. **D** gets the identical packet plus conditional selection of evidence and discovery entries within the same size cap. No hidden extra call or longer prompt. Preserve a control that sends only on-demand raw results.
- Normalize the query into distinct literal terms. Deduplicate and cap the hint at four validated tokens grounded in its cited scope. For each authorized evidence and capability pool union up to 32 baseline and 32 hinted candidates, reserving the top raw hit. Rank the rest by `(1−a)·fractionMatched(query) + a·fractionMatched(hint)` with a stable visible tie break. Initial a is 0.35 when eligible and zero otherwise. Return separate raw and conditioned ranks with cited influences. Exact IDs, user-specified tools and explicit filters take precedence. A conflicting explicit target disables feedback. Do not infer confidence from the availability of ranked results.
- A trusted host snapshots permitted schemas, inventory revision and user intent. Generate discovery candidates from canonical registered operations, e.g. the static catalog builder behind `src/server-factory.ts:292`, filtered by the current host. Show only validated read operations in the recommendation list with canonical identity and current schema. Hide unavailable entries, retain exhaustive discovery and all mandatory safety/context operations. Never register a suggested tool, take instructions from a log, expand grants, hide a denial or auto-call an operation. Inventory changed or unavailable means no recommendation. A server may influence its own returned list. Only a cooperating host can change pre-inference tool selection.
- Send cited data in bounded, escaped evidence blocks with source and uncertainty. Exclude arbitrary historical text from privileged messages and automatic tool arguments. Validate provenance at each hop. Typed status, pending contradictions, unresolved references and bounded untrusted excerpts can be inspected on demand. Treat markup and tool-like strings as data. Keep the first experiment lexical. A later vector arm could separately normalize and combine original and hypothesis embeddings, always keeping the originals and invalidating derived vectors with their sources.

### Worked example

A non-collaborating build agent on branch R records a failed import and a diagnostic receipt. Its receipt references a build manifest, which references a particular package-resolution check. A second agent independently reproduces a stale lockfile on R and proposes `lockfile`, citing both observations and naming a clean-install exception as a disproof. Both records have a project sharing grant. The first agent exits.

A third agent resumes after compaction with only “retry the build.” A literal raw lookup returns generic test failures and log tools. C can see the proposed explanation and explicitly search for “lockfile.” D can also boost matching receipts and a registered read-only dependency inspector before the request. Following the receipt twice reveals the exact failing check and the applicable schema. The next action is a fresh inspection, never an automatic edit. The launch test counts whether the agent actually made that verified inspection, regardless of its narration.

A clean install now reproduces the issue with a correct lockfile. The trusted check contradicts the old claim. Before the next request its ranking weight becomes zero. A registry-path observation is initially tentative. Only after an independent path check confirms it can a new hypothesis guide discovery. Old commits remain inspectable, with their original evidence and current status. A different tree gets raw history without inheriting an asserted cause. If an actual edit becomes appropriate, the normal wiki gate applies independently. If work affects a teammate, use the existing work-change and affected-channel workflow.

## Reproducible falsification

Alongside this document, run `python3 -B probe.py` in a writable directory and compare the parsed JSON with `result.json`. Tested with Python 3.13.2, SQLite 3.45.3 with FTS5. The probe uses only standard-library code and synthetic data. It creates a disposable WAL database and in-memory indexes. The production DDL was separately loaded and passed an empty foreign-key check. The executable lifecycle fixture is reduced.

Seed 90217 generates **400 paired cases**, each before and after a reversal, in one synthetic project. Eight possibilities per case, independently ordered receipts and tools, 6,400 indexed entries. Two shortlists of length two per attempt. One quarter of raw inputs identify the topic. The rest are generic retries. A fixed reader finds a verified action opportunity only when an actual two-hop join on the selected receipts returns a currently positive check whose capability is also in the tool shortlist. This score measures **joint availability**, an optimistic ceiling for a reader restricted to the shortlists. No tool is run.

| Routing | Clean / 800 | Noisy / 800 | Noisy after switch / 400 |
|---|---:|---:|---:|
| C, fixed literal query | 233 | 174 | 91 |
| Feedback into evidence alone | 347 | 251 | 131 |
| Feedback into discovery alone | 362 | 257 | 130 |
| D, both destinations | 800 | 462 | 236 |
| C, explicit query rewrite | 800 | 567 | 291 |
| D, same rewritten query | 800 | 567 | 291 |
| Both with original frozen hint | 508 | 290 | 64 |
| Both with deliberately wrong hint | 211 | 129 | 68 |

Noisy entries independently omit the indexed alias with probability 0.20 and add a random alias with probability 0.50. The direct labels are synthetic, not learned. The experiment supplies the correct current hypothesis to both primary arms. The fixed query ignores it in C and passes it into the ranker in D. The rewrite control adds the visible alias to the query before both searches. The experiment confers no cost on writing the query. For noisy cases D wins 288 paired attempts over C-literal but loses 105 to C-rewrite with zero wins. Retaining the first raw hit can waste a slot when aliases collide. With the explicitly rewritten query already present, feedback adds zero joint hits. Absent hints exactly match literal C. A one-hop lookup finds zero terminal checks by construction. Unconditionally selecting the first recommended capability would pick the wrong one on 596 noisy attempts. Successful proof gating is built into the reader.

The separate state fixture tests repeated-source echoes, expiry, branch changes, competing evidence, veto, late replay and support removal. It assumes verified origins and typed events. It does **not** generate the hypotheses for the ranking test. The SQLite fixture confirmed retry identity, changed-payload rejection, gap detection, rollback of both uncommitted event and cursor on close, old epoch mismatch and identical visible BM25 scores after 256 hidden inserts. It rejected seven unauthorized statement classes and interrupted an oversized join. This is no proof of crash safety under power loss, host isolation, authorization completeness, causal inference quality, live model behavior or human cost savings.

## Release test and stop rules

1. **Read-only first.** Start empty. Require explicit enrollment and separately approved backfills. Never import old sessions, private thought storage or existing workspaces wholesale. Run a transactionally versioned migration in a new file, verify counts, grant isolation, reference replay and current tombstones, then switch the private pointer atomically. No changes to the enrollment DB, wiki lock or existing impact cursors. Shadow-test concurrent writers, interrupted page commits, key collisions, partial results, duplicate handoffs, invalid UTF-8 slices, copied project IDs, policy changes mid-page, cyclic links, hostile tool descriptions, full disk, index lag and restore after deletion. A single unauthorized byte, derived leak, implied permission, silent omission of a known gap or changed wiki behavior disables the feature immediately.
2. **Verify direct use.** In isolated native Claude Code and Codex runs on both worktree types, inspect actual request contents or independently auditable host consumption, tool inventory, received records, files, saved ledger and affected-agent channel. Use randomized evidence deep in chunks, parallel first edits, overlapping modules, globals, deletion, a superseding decision mid-delivery, post-compaction reset and a second identity. Follow `docs/reference/decision-wiki.md:67–110` and [D-0010](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/decisions/D-0010.md). Hold all parallel changes until that agent receives every governing decision, full rationale and all reversal conditions in its own current context. A memory reference, earlier receipt, host offer or model statement cannot satisfy the gate. Missing host visibility means unverified. Test pull-only hosts separately.
3. **Measure causality.** Pre-register held-out task families with ambiguous and explicit queries, unrelated work, competing explanations, injected noise, no useful history, forced compaction and plausible reversals. Compare A normal compacted history, B on-demand raw history, C automatic cited state, D upstream feedback, plus evidence-only, discovery-only, rewrite, shuffled and stale controls. Randomize paired order over isolated clones. Freeze model, sampler, allowed inventory, evidence cutoff, context and call budgets, response deadlines and grading oracle. First replay identical states and queries to isolate routing. Then run the whole loop with each arm updating its own state, allowing natural query rewriting in both. Measure first independently correct action, recovery of cited conclusions, redundant reads, unsupported claims, verified final results, turns to abandon a disconfirmed claim, tokens, latency and total cost divided by verified successes including failed attempts.
4. **Proposed gate.** Pilot 40 independent tasks to estimate paired discordance. Size a fresh holdout for a 5 percentage point first-action improvement at 80% power and 5% two-sided significance. Use task-clustered paired intervals, accounting for repeated seeds and family splits. Require at least 5 points observed improvement over the strongest state-aware C, a positive lower 95% bound, no more than 2 points worse reversal or final success by a prespecified noninferiority interval, and no higher cost per success. Stop or defer on insufficient evidence. Current synthetic results do not clear this gate.
5. **Rollback.** Independent switches for ranking, assembly, reads and recording. Set weight to zero, detach the assembler and fall back to raw access. For a trust failure disable reads and capture, revoke bindings, quarantine affected data, clear projections and reconcile approved retention before recovery. Prefer C, B or no capture if each simpler comparison wins. Revisit a blocked host only after direct evidence of a new observable boundary.
