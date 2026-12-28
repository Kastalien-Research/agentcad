# What belongs in project memory?

[Overview](README.md) · [Interfaces](protocol.md) · [Feedback](feedback.md) · [Lifecycle tests](evaluation.md) · [Executable SQL layout](lab/contract.sql)

**Design target.** A future worker can find what an earlier agent saw, did, reported and verified, down to an authorized byte range. A future reader can also tell when that record is incomplete. The history includes enrolled agents who never collaborated, claimed a Hub task or met a successor.

## Project history before salience

The unit of coverage is **every agent working on the project**. Once authorized project capture starts, each participating host binds each worker, child and session to a stream, even for an unassigned worker, an aborted run or a worktree no one visits again. Store the events incrementally. An agent exiting, failing to write a summary, or judging something unimportant never decides what enters the history. Preserve unsuccessful attempts, negative results, corrections and uncertainty.

Use [Hatchery’s cross-session interface](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) as the baseline. List sessions, search with FTS5, open exact turn windows and run bounded read-only SQL. Extend it with source-attributed events below each turn and a project query across agents. Each stream is a logical log. A physical database can hold many streams that have the same audience. A worker can investigate history without a summary, a graph, a ranking service or a prior handoff.

**Three independent questions**

| Question | Rule |
|---|---|
| Did the event happen within observable project work? | Record every authorized observation with its fidelity, including errors and failed work. Describe detected omissions. Never discard an allowed observation for low predicted usefulness. |
| Who may read it? | A standing project grant can make the permitted representation queryable by an authorized successor without the author selecting it. Keep restricted material in its approved audience. Never grant access merely because two agents share a project. |
| What deserves lasting prominence? | Deferred. Leave all permitted records discoverable through the ordinary query surface. Neither an agent’s citation, a ranking score nor an automatic suggestion constitutes promotion into organizational memory. |

**How to check coverage.** Compare the authorized launcher roster with bound streams and terminal receipts. Distinguish an observed empty session, a known missing worker, an interrupted stream, and a roster of unknown completeness. A worker outside the launcher can leave no detectable trace. Report coverage only for the roster, time range and observable classes the witness can attest. Never expose restricted workers or counts to another audience. A perfect account of all activity is an aspiration. The service can establish exactness only for the admitted observations.

A project can begin with a safe fixture. The project-history test requires a real queryable result, including enough approved content to distinguish a failed attempt from the fix. Capturing only timestamps or relying on an agent to opt in after the fact fails that test. If an adapter, permission or quota prevents capture, record the limit where allowed and report partial coverage.

## 1. Custody and trust

A **vault** here means one SQL database owned by one broker for one project and one exact audience. It is unrelated to Autodesk Vault. Membership and role checks happen at the broker. Changing which rows are visible can require a new audience. All rows contributing to a shared full-text index or derived state must be admissible to **every** reader of that index. Separate personal and project databases. Do not use a shared index filtered after scoring.

| Deployment | Owner and authority | Coverage and limits |
|---|---|---|
| Single owner, one device | Local broker under the owner's account, private data directory outside Git, one writer per database | Can combine the owner's explicitly enrolled sessions across worktrees. A Unix account shared by multiple tools is one trust boundary. Filesystem-readable secrets and client-supplied agent IDs do not isolate hostile processes running as that owner. |
| Several agents on a trusted device | Same broker, distinct trusted launcher bindings, project-approved event classes released to a common audience as work happens | Separate private from shared history by policy. Real confidentiality between mutually untrusted users requires separate processes and accounts or a service boundary. |
| Several devices | Separately authenticated project service, one authoritative writer per shared audience, device outboxes | Upload approved records. Serve shared reads online with current authority. A disconnected worker may continue its local history. It cannot claim current team state. Avoid unrestricted offline replicas. |

A shared reader who needs **both** personal and project evidence requests two named views. Each returns a separate cut and coverage statement. A private synthesis can reference both for that reader and lives at the intersection of their permissions. It cannot be exported as project evidence. The first release permits only single-vault persisted edges and claims. Publish an explicitly authorized, self-contained set of public sources before constructing public claims. Never create a dangling edge to a private ID.

**Example of a hidden row.** A private record about a rejected diagnosis may sit in storage. Another agent has no permission to see it. Even if the server omits that record from the results, including its text in corpus statistics can reorder the two results the agent *can* see. A private contradiction can similarly change the label beside a public diagnosis. Both effects were [reproduced](evidence/README.md). “Hidden” describes the reader's access boundary. A row left out of a prompt for lack of space can still be fully readable.

## 2. Enrollment and capture boundaries

Deployment starts disabled. At project activation a human or enrolled owner approves the source classes, audience, destination, expiry, body and storage policy. Apply it to all project workers from their first observed event without requiring individual editorial choices. A worker outside the approved boundary is a coverage limitation. Bind `(authority, project, enrollment, workspace?, principal, host, nativeSession, child, producer, incarnation)` using a trusted launcher or broker exchange. Project identity is assigned once. A path, Git remote, display name, model brand or claimed problem ID is not an identity proof. A session child gets its own binding and context epoch. Require current authorization for assignment changes, delegation and resume.

- Resolve the project’s existing Git-common marker and authoritative enrollment. Confirm a legacy path match before attaching history. A new clone, copied marker, moved project without a trusted binding, unknown host identity or conflicting enrollment stays unattached. A linked worktree keeps a distinct tree ID, source revision, dirty snapshot identity and wiki resolution.
- Bind a stable pseudonymous actor separately from a fresh process, human-facing team, native session, child, execution run, attempt and context epoch. Use [run pins](contracts.md) for version-sensitive operations. Unknown fields stay unknown. Never use an agent name to join sessions.
- An explicitly bound, standalone or inherited session can bypass the plugin's normal join. Give the launcher an explicit enrollment path independent of Hub assignment. A missing hook or unsupported host must be recorded as a coverage limit where detectable. No silent fallback to reading unrelated transcript directories.
- Present a capability statement for each adapter version. Include the event kinds it can attest, phase, observed source order or ordinal, truncation rules, reset boundaries, guaranteed call IDs, supported receipts, actual field presence and known omissions. Derive this from direct testing, then store it on the stream. Advertised hook support alone does not establish delivered fields.

### Sources and granularity

One event per fact, many events per turn. The `turns` SQL view groups them without flattening concurrency. A host request can contain a retransmitted transcript. Reference retained earlier spans where exact reuse is verified. Do not record the entire prefix as new independent experience on every turn.

| Source | Candidate facts, after explicit admission | What cannot be inferred |
|---|---|---|
| Host and launcher | Session opened / resumed / closed, parent-child creation, input submitted, model step attempted, visible assistant response, compaction boundary, context reset, selected tool request | A hook invocation need not imply that a request was transmitted. Never seek private chain of thought, credentials, private control text or opaque reasoning payloads. |
| Tool and file observers | Proposed operation, permission outcome, dispatched call, error, result, return to host, reviewed file digest before and after, test exit and trusted measurement | A request is insufficient evidence of execution. A changed file alone cannot identify the writer. A timeout may leave a side effect. |
| Hub journal | Permitted membership, ownership and task changes, intents, reported changes, impacts, channel posts, replies and acknowledgments | A stored message establishes a post. Confirm actual delivery, agreement and output correctness separately. The journal misses unreported local edits. |
| Explicit agent statement | Observation, uncertainty, hypothesis, falsifier, cited spans, [action grounding](grounding.md#what-the-agent-records), handoff or correction | Truth, independence or authority to act. |
| Optional cooperating host | Candidate list, receipt for exact assembly and submission, resulting context epoch, tool catalog version | Whether a model understood it. [Gateway observations](gateway.md) are optional and have distinct witnesses. |
| Control plane | Enrollment, policy changes, stream cut, known drop, revocation and purge receipts | New corroborating evidence. Keep operational events out of agent search unless a separate authorized view permits a specific field. |

At this baseline, installed wiki integrations use session and pre-tool events, Claude Code's `PostToolBatch` and Codex's `PreModelRequest` and `PostCompact`, among other callbacks. Their dispatch rules are specific to the gate. Codex's callback does not echo the delivered result. A `PreToolUse` adapter can assert an attempt. A separate tested result observer or executor must assert completion. See the [local contract](../../reference/decision-wiki.md#delivery), [Claude hooks](https://code.claude.com/docs/en/hooks) and [Codex hooks](https://developers.openai.com/codex/hooks/). Unsupported capture stays off. No replacement of the installed hook chain.

## 3. Event and storage contract

[contract.sql](lab/contract.sql) is an executable layout for **a fresh research database**. It specifies keys, checks, chunks, FTS5, consent grants, intake coverage, deletion fences, stream cursors, outbox, indexes and operational receipts. The tables alone are insufficient to enforce the following rules. The service owns transactions, policy, external deletion state and validation. The [run registry](contracts.md) has a different retention basis and lifecycle.

| Layer | Fields and constraints |
|---|---|
| Authority | `vault` identifies project, audience, issuer, policy epoch, retention epoch, rules and redactor. `recovery` is a local mirror of an externally allocated incarnation, deletion serial and writer fence. `grant_rule` binds principal, verb, destination and expiration. Missing, mismatched or expired grants deny. |
| Source | `stream.sid` is an opaque producer identity with a durable source namespace. Reuse its incarnation only when continuity is established. `next_position` is the next consumable position. Native sequence and local position may differ. |
| Receipt | Internal `seq` is monotone in this database, possibly sparse. `eid` is globally random within the authority and never reused. `(sid,pos)` and `(sid,nonce)` are unique. `end_pos` is inclusive and equals `pos` except for a bounded explicit gap. Server admission and expiry use authority time. |
| Source replay | `source_map` binds a keyed, scoped native identity to one event receipt. `deny_source`, `deny_position` and `suppression` survive deletion of event details. They can precede the target. An erased equality check is null and cannot authorize a replay. |
| Event | Version, observed time with uncertainty, source and admission provenance, turn / step / call, context epoch, scope, kind, approved media type and byte length, fidelity, origin, redactor version and policy epoch. `fields_json` is a versioned per-kind allowlist. Unknown variants are withheld. |
| Action and source | Link the acting agent’s declaration to a logical action, its target and the independently observed outcome. Build [module and resource lookups](grounding.md#query-in-either-direction) from permitted action links. Keep missing declarations explicit. |
| Payload | Zero or more 64 KiB chunks up to 8 MiB per event. Number from zero. All except the last are full. Verify total length, part order and exact digest at admission and when serving. An empty authorized payload has the digest of the empty string. Missing bodies have no content digest. |
| Relationships | `edge(source,relation,target)` points to earlier authorized events. Examples include `responds_to`, `observed_from`, `based_on`, `contradicts`, `supersedes` and `derived_from`. Reject self, future or inaccessible references. A later linking event can connect out-of-order arrivals. `veto` prevents resurrection. |
| Delivery | `outbox` binds stable publication, source, destination, target identity, epoch, operation and disposition. `importer` carries source identity, authorized start, contiguous cut, checkpoint and lease fence. `coverage` retains closed intervals and boundary type. |
| Rebuildable data | `search_doc` maps opaque events to internal FTS document IDs. `projection` tracks definition, coverage, policy, retention, next expiry and dirty state. `exposure` is minimal operational evidence of a bounded request stage, never a retrieval source. |

**Payload policy.** For any class without body approval store only permitted metadata. Define usable body classes at enrollment, including the actual observations needed for recall. Allow specific visible messages, structured results or sanitized excerpts only by source and destination. Separate content approval from sharing approval. Validate type, encoding, depth, counts, byte lengths and field names. Remove sensitive paths, headers, private wiki material, query string secrets, connection strings and unapproved binary or nested content **before any durable write**, including telemetry and temporary spools. Unknown free text requires explicit permission. Reject undecodable or ambiguous data. A keyword scrubber cannot certify arbitrary output safe.

Classify the entire allowed unit before chunking, indexing or truncating. If it cannot be safely bounded in memory, use an approved streaming classifier with proven boundary handling or record metadata only. Test split secrets, nested JSON, escaped and multibyte sequences. Preserve exactly the admitted bytes without implicit newline or Unicode rewrites. A redacted or truncated representation gets its own identity and fidelity. Do not expose an original secret's hash or length as a substitute. For low-entropy values keep only scoped keyed equality checks at the trusted broker when necessary. No cross-audience deduplication oracle.

## 4. Append, retry and coverage

The host adapter captures a typed envelope in memory, obtains or resumes its writer lease, and allocates a retry nonce **once**. Stable native keys incorporate issuing authority, source incarnation, native session, event position or call, phase and subpart. Include a true source epoch when an upstream journal restarts. Exclude importer identity, destination transport attempt, redactor version and local restore generation. Use a separately protected stable suppression key for the replay horizon. Fresh aliases of an old source require a verified crosswalk. Without one, disable re-import. Anonymous reports with no stable source key can only deduplicate retries of their own nonce.

```text
accept(envelope, binding, fence):
  authorize current issuer, role, grant, audience, adapter, limits
  validate origin identity, complete input class and approved representation
  BEGIN IMMEDIATE on the active writer
    check authority watermark, writer fence, lease, policy and expiry again
    find prior receipt by source identity, SID/nonce and SID/position
    check source, position and EID suppression before returning any old response
    identical authorized retry -> return original receipt, no new rows
    incompatible identity, nonce or bytes -> reject, roll back, record bounded incident
    future position -> reject with private resync request, never leap a hole
    suppressed position -> commit an opaque withheld receipt when needed for continuity
    otherwise insert receipt, event, chunks, same-view edges and source binding
    update FTS or set dirty, invalidate affected state, persist authorized outbox
    advance stream, coverage and any fenced importer checkpoint in this transaction
  COMMIT before acknowledging
```

- The logical fingerprint covers the canonical producer envelope and source identity. Canonical order, typed fields, integer time units and length framing are versioned. Preserve the original approved representation and classifier version for a retry. A policy change can withhold it. Never reclassify the same nonce into different bytes and call that an ordinary replay. A permitted transformation is a new event linked to its source. Retire equality keys when content must be forgotten.
- A prior source mapped under a new importer receives a private “already handled” outcome. Account for that intake position as an alias where needed for a contiguous checkpoint. It earns no second evidence root. A denied ID with an otherwise unrecognized source must install a durable **source** fence before allowing a new identity. If authority cannot establish one, halt that stream. A withheld position never enters search.
- Bound gap sizes and require an authorized producer to witness a lost interval. Gaps can never overlap receipts. A later recovered fact arrives as a new linked event with original coordinates. It does not overwrite the gap. Versioned repair requires explicit reconciliation. A receipt sequence gap by itself says nothing about a missing fact.
- In one batch use all-or-nothing semantics. A failed trigger can abort just one statement. Explicitly roll back the transaction. No `INSERT OR REPLACE`, generic mutation API or editable backing file. Enforce an operation allowlist at the writer. Index rebuilding and retention have separate privileges. Recovery is at-least-once transport with idempotent acceptance.
- Proposed local capture budget is 25 ms to durable admission or a bounded owner-only sanitized pending file. Create exclusively, sync, atomically rename and sync the parent. Cap pending files at 8 MiB per vault and 24 hours. When unavailable, surface degraded coverage and drop unapproved or over-limit bodies. A missing hook before durable intake may be undetectable. Never block the unrelated wiki hook, infer success or declare completeness from consecutive local numbers.

### Where XREF obligations live

The [XREF registry](contracts.md#who-needs-to-know) retains the source, consumption evidence, review positions and active responsibility for an output. The Hub owns its conversations. An operational record links the change, affected work, assignment and [outstanding communication](protocol.md#delivery-and-recovery). The archive can import permitted observations for historical questions. Deleting an optional history, shutting down search or expiring an agent’s lease cannot mark a required notification complete. Record an authorized observation of reference use even when shared memory is disabled, if that signal is available to coordination. Never infer another agent’s private reading activity from inaccessible records. Disclose any coverage limit without identifying hidden users.

Keep separate records for the source position checked, the last reviewed change, outstanding questions, Hub event cursor, message receipts, wiki delivery and memory import. For each directed request retain the authorized scope, recipient and assignment, arrival position, initial ping, interval, window, last dispatch and recipient acknowledgment when present. Keep the producer’s actual outreach distinct from a workspace notice. Record any substantive disposition, agreement, follow-through and verification separately when observed.

The [wiki reread](protocol.md#reread-the-wiki-before-the-next-change) uses a delivery position for each agent, session, context and module. Compare durable message order, not wall-clock timestamps. Repeated pings refer to the same request. A new targeted message gets a new position. The routing record must identify the target agent, assignment and affected module or a reference that resolves to it. Today’s plain channel text alone cannot establish this binding. Neither importing a message nor delivering wiki context can acknowledge it on the agent’s behalf. A storage acknowledgment below only confirms replication.

Apply the operational retention and access rules at each destination. Keep only the permitted routing evidence needed to recover the exchange. If an authority withdraws access, withhold the body and re-resolve the route. Missing required evidence leaves the relevant claim unverified. Never reconstruct restricted content from the archive to fill a gap.

### Hub import

Use `readWorkspaceEvents` through the authorized route. A feed containing data the importer should never see needs a separately authorized projection or stays disabled. Scope membership does not grant a right to republish. Exclude unrelated channels and private wiki bodies. Use an explicit authorized starting cut, e.g. `start_after=58` for new events only. A historical backfill is a separate consent event.

1. Bind workspace and source epoch. Obtain an authenticated head checkpoint or record an open upper bound. A local cursor alone cannot identify an upstream restore. If the source lacks a durable epoch, require operator confirmation after a suspected reset.
2. Acquire one renewable importer lease and increment the fencing number. Page in ascending journal **sequence**, exclusive of the last contiguous acknowledgment. Several events can share a workspace revision. An empty page can report revision zero. Never reset or advance from that value. Use a bounded page, initially 100.
3. Validate ordering, exact duplicates, first expected position and cut. A private importer can account for withheld records internally. An opaque filtered feed requires a source-issued continuation and coverage proof. Never expose hidden source counts. Stop on unexplained holes, overlapping revisions with changed bytes, rewind, unknown schema or membership loss.
4. Commit all page effects and the new checkpoint under the same lease fence. A resumed worker must re-fetch the old page after ambiguous failure. Poll on reconnect and as needed. SSE wakeups and ordinary impact cursors are independent of this feed.
5. For absence questions require a named source population, known start and final checkpoint, no unresolved relevant omissions, all required observation types and sufficient fidelity. Report “no matching admitted record in this covered interval” at most. Receiving 59 and 60 after 58 is contiguous. Receiving 1 and 3 against a claimed final 2 is inconsistent. Neither a row count nor `max(seq)` proves coverage.

### Publication to a common project log

- For each class covered by a standing grant, local intake and its project publication offer commit together without a manual handoff. A sender runs independently of the departing agent. Manual release creates a separate approval event and outbox item. Both choose the audience and the minimum useful representation. A claim can be shared only after its complete approved support closure is available there. Assign fresh destination IDs and translate references. Disclose no private source IDs or paths.
- A sender rechecks permissions and withdrawal state at send. Receiver authenticates issuer, audience, policy, sequence and target identity before admission. Initial limit is 128 records or 256 KiB per request. Larger approved objects use bounded staged chunks, expiry and one atomic publish after verified reassembly. Staging is never visible to readers.
- Prioritize controls over offers. Apply a withdrawal before content even if it arrives first. Retrying an offer cannot undo it. Store an acknowledgment only after durable receipt. A lost acknowledgment resends the same publication ID. Separate independent actor streams from the shared commit order. No inferred global causality from adjacent rows or wall clocks.
- A shared read requires live policy and withdrawal freshness at its serving authority. The project authority must register the withdrawal **before** it is described as effective project-wide. Until unreachable destinations reconcile, report pending propagation and quarantine affected stale readers where enforceable. Revocation cannot retract prior human or model exposure. An offline local deletion cannot synchronously erase a remote copy. Disallow publication when this limitation conflicts with source policy.

## 5. Expiry, withdrawal and restore

Production retention is undecided. A short test window cannot establish lifelong recall. No salience rule shortens storage. Proposed defaults solely for an opted-in trial are 30 days for approved historical events, one context epoch for active packets, 24 hours for spools and seven days for minimized operational receipts. Shorter source or destination limits win. The suppression horizon must cover every possible replay, replica and backup. Retire unprovable sources when even an opaque fence cannot be retained. No permanent history guarantee.

**Withdrawal flow.** Authenticate the owner, durably advance an independently stored deny serial and invalidate access before replying. For every named source, alias and published copy, enumerate reverse dependencies **before** deleting edges. In one transaction install source / position / event fences, mark affected derived records unusable, remove FTS rows and document mappings, delete payloads and sensitive metadata, destroy private equality checks, cancel pending offers, enqueue withdrawals and advance retention epoch. If the closure is too large, fence the entire projection or audience until rebuilt. Disable an adjudicated claim even when its disproof later expires. Reconsider only under a fresh cited claim. Expiry checks occur on every read and before release, independent of the sweeper.

**Storage hygiene.** Reapply and assert foreign keys, trusted-schema settings, secure deletion, timeouts and durability on **each connection**, including restore and migration. Enable both SQLite [secure_delete](https://sqlite.org/pragma.html#pragma_secure_delete) and [FTS5 secure-delete](https://sqlite.org/fts5.html#the_secure_delete_configuration_option) on a qualified build. A fresh clean rebuild is required if the index format or settings are unsuitable. Reclaim idle readers, checkpoint and truncate WAL safely, retire old index segments, handle temp files, cache copies, replicas, object staging, exports and backup expiry. Logical unavailability is immediate at the updated authority. Physical reclamation is a tracked operation with its own verification and deadline. Neither a SQL DELETE nor these options prove physical sanitization of all media.

**Recovery protocol.** Start quarantined. Obtain a fresh incarnation and writer fence from outside the restored file. Reconcile newer grants, revocations, membership, cutoffs, retention, suppression, retired streams and publication controls against the independent authority. Reject stale spools. Verify content and foreign keys, rebuild all derived views from eligible rows, compare checkpoints and source identities, then make the new incarnation readable atomically. Prior handles remain unavailable. An explicit re-resolution can issue a new handle only after proof of identical permitted bytes. No authority checkpoint means no service. The [recovery fixture](lab/admission.py) deliberately demonstrates what goes wrong if a backup connection has foreign keys off.

## 6. Release discipline for reads

Open a bounded database snapshot after authenticating the caller, intended destination and operation. Bind the exact audience, incarnation, cut, permission generation, retention generation, relevant run and earliest expiry. Query only this permitted universe. Revalidate authority, lease, deletion watermark and expiry **at the broker's response release boundary**. Serialize this check with revocations at that authority. If the lease changes during buffering, discard the answer. For multi-page data repeat before each bounded response. Bytes already released cannot be recalled. Losing a grant also requires retiring previously issued packets and restarting a contaminated context before further assisted use.

Treat a search result, cursor, snippet, aggregate, score, graph path, negative answer, error, subscription or cache hit as a disclosure. Use the same policy for each. Private and public writes cannot share exposed activity counters, indexes or cache keys. The initial design aims at functional isolation. Timing and shared-resource contention remain potential channels. Stronger isolation requires separate scheduling and deployment before making a stronger claim.
