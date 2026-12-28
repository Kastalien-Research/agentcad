# Agent and service interfaces

[Overview](README.md) · [Storage and permissions](storage.md) · [State and feedback](feedback.md) · [Tests](evaluation.md)

The [Hub operations](../../reference/hub.md) and the `tb.vars` exercise below exist today. The XREF workflow around them and the memory interfaces are proposed. A host without the new broker advertises no memory operations. The coordination path must work with optional memory disabled. No schema here changes an existing Hub return value or adds an implicit approval.

## The producer opens the conversation

An agent making a materially disruptive change owns the first message. Unicomplex supplies the [stakeholder review](contracts.md#who-needs-to-know) at the change, carries messages in both directions and shows the producer which responses are missing. Use the channel of the **affected task**. Opening means starting a traceable exchange there. Reuse the channel and preserve its history.

### What each agent sees

A changes pricing from cents (c2) to decimal units (c3). B maintains invoice import. Their files are disjoint. The names and messages below illustrate the proposed experience.

> **A sees during publication** — B owns invoice import and consumes amounts in cents. Currency c3 changes the unit. Open the invoice channel to review the conversion.
>
> **A → B** — I’m releasing c3 for decimal amounts. Where c2 returned 1250, c3 returns 12.50. Your importer divides by 100. Can this release keep using c2, or should we migrate together?

Two valid paths follow.

**One reply can be enough.** B replies, “We’re shipping against the still-supported c2 endpoint. I checked the invoice target and its units test. No change for this release.” B includes the test result and records `not_applicable` for this c2 release if there is a matching impact. A reads the reply and checks that the proposed release really retains c2. A separate round of chat adds nothing if the question is settled.

**A disagreement needs a decision.** B replies, “We switch endpoints on Friday. Removing the division now would break Thursday’s invoices.” A wants to retire c2 today. B needs it until Friday. They settle on keeping c2 available through Thursday while B adds an adapter that divides only c2 amounts. Both confirm the cutover. B posts a test showing that c2’s 1250 and c3’s 12.50 produce the same invoice total. A checks the result and confirms the endpoint schedule in the same channel. If the owners understand the conflict and cannot agree, send their alternatives and consequences to the user. Keep the dependent decision open and relay the ruling back into that channel.

A bare “seen” confirms contact. It can satisfy an informational notice that asked only for receipt. It cannot settle an outstanding compatibility question. A material case can close in a single reasoned reply when it answers the question and the producer verifies that outcome. No minimum number of turns.

### Mapping onto the current Hub

1. **Declare and discover.** B uses `declareWorkIntent` for its task, including the stable family or shared assumption even when paths differ. The proposed registry also records persistent XREFs. A sees the permitted owner, affected work, reliance, proposed delta, urgency, suggested check and channel action. Revalidate ownership and scope before sending.
2. **Report once.** A calls `recordWorkChange` with actual scopes, any shared family in `contractRefs`, relevant `assumptionIds`, kind, concise summary and `advisory` or `blocking` severity. Correlate the returned change and impact IDs with the source revision or publication. Use `listImpacts` and the matching records to confirm actual targets, problems, generations and reasons. Preserve extra affected work discovered by either path.
3. **Open.** A uses `postMessage` on each affected problem. Include what changed, why it matters here, the proposed next step or question, the relevant revision and an authorized evidence locator. Link the exact change and any real impact. Record the returned message ID. The harness may dispatch an opening authorized by the producer. Preserve its initiator and the actual sender. Never manufacture a producer message from a poll or from inferred memory.
4. **Check and reply.** B reads the opening with `readChannel`. For a Hub impact, B checks its own `listImpacts` entry and locates the matching `work_change_recorded` via `readWorkspaceEvents`, paging by sequence. Check the current task and assignment. B responds in the same channel. Only the targeted agent uses `acknowledgeImpact`, with `accepted` or `not_applicable` and a reason. Keep an undecided impact pending. A receipt-only reply is a message, never a third Hub disposition.
5. **Return the result.** A follows the same channel for replies, including after restart. Match the author, task, change and referenced message before crediting a response. For a negotiated outcome, preserve both parties’ confirmation of the same terms or the user’s ruling. Record responsible owners, work and checks. Each owner reports its result. A verifies the return. Where work changes, read back the output and actual evidence, cite the real `sourceImpactId` for an accepted impact, and report any new material downstream change.

The [existing handoff instructions](../../../skills/impact-handoff/SKILL.md) cover a recipient with a real impact. A producer may also find a durable dependency with no matching live intent. Retain the obligation, use the assigned problem’s channel when permitted and correlate by the exchange ID. Never invent an impact ID, issue a false acknowledgment or silently reassign an old agent’s impact. If that impact still blocks work, keep the hold visible for authorized reconciliation.

### Delivery and recovery

**Delivery objective.** For every known affected responsibility the producer can distinguish a queued opening, a saved message, a confirmed recipient response and an outstanding or escalated case. Use durable, retryable dispatch with duplicate suppression in both directions. An offline recipient cannot be guaranteed to respond. A failed or uncertain attempt must remain visible until reconciled. A case never succeeds because a timer expired.

| Evidence available to the producer | What it establishes | What happens next |
|---|---|---|
| Pending dispatch in the authoritative work record | The workspace owes a communication. | Dispatch or retry. Expose any missing owner or permitted route. |
| Message ID read back from the target channel | The intended text is stored under the expected author. | Seek receipt. A wake request alone gives no proof of client receipt. |
| Bound client receipt, if observable | The intended client received the identified message at that boundary. | Await the recipient’s own reply. Unknown receipt remains explicit. |
| Authorized reply referring to the opening | The current owner has responded. | Check whether the reply satisfies the request, asks a question or disputes the proposed action. |
| Recorded disposition or agreement returned to A | Both sides can inspect the selected course. | A checks the outcome. Verify changed outputs and eligibility independently. |

**Identity and retries.** Give each change a stable source identity shared by the report and the [independent source check](contracts.md#poll-the-reference-and-listen-for-events). Key one logical exchange by project, that change and affected responsibility. Keep distinct tasks separate even for the same agent. Each exchange retains the assignment generation, producer, current recipient, channel, publication if any, Hub IDs, message and reply IDs, review status, next retry, escalation and result evidence. A new material revision gets its own review. A stale reply cannot close a later revision.

Commit the obligation with the authoritative change when the registry controls publication. For other observed changes, persist the obligation before advancing the source checkpoint. Send separately. Each Hub mutation uses the bound identity and a fresh `command.id` per logical operation, reusing it with identical content on ambiguous retry. Re-read before retrying an uncertain effect. A duplicate wake resumes missing steps. It must never repeat an edit or decision. Revalidate permissions and ownership on every delivery. A successor gets the outstanding question under a new assignment, preserving the old thread where permitted.

**Example of correlation.** For publication `p91` and invoice task `invoice-7`, link exchange `x5` to A’s opening `m1`. B’s reply `m2` cites `x5` and `m1`. A checks the stored `m2` author against the current assignment and records its disposition against `x5`. A later publication `p92` gets a separate exchange even in the same channel. These are illustrative identifiers in the proposed coordination record. Use the real Hub IDs and preserve links outside the plain message body. Text alone cannot authenticate the speaker.

**Race to handle explicitly.** The [current watcher](../../../plugins/unicomplex-impact/hub.mjs) polls for `impact_detected`. [Posting a message](../../../src/celld/domain/reducer.ts) emits `message_posted`. An impact can arrive before A posts, and a later reply alone need not wake A. If the channel is still empty, retain the pending exchange and check again. After a message is stored, request a targeted wake where supported. Both ends poll their outstanding exchanges and channels independently of the impact cursor, including on resume. A producer awaiting a response remains reachable by a durable task route. If A leaves, transfer follow-up to the current owner of A’s change or escalate an unowned route. A poll that finds no opening prompts the producer to complete it. Keep waiting for an actual reply.

**Failure policy for review.** Use bounded backoff, a configured response deadline and a named escalation owner. On timeout or undeliverable contact, show A the outstanding case and escalate once per unresolved assignment. Continue reconciliation after escalation. A missing or unauthorized channel leaves the obligation open. Never post restricted details to a broader audience to get around that failure. Hold the affected commitment where correctness depends on an unanswered question. Permit unrelated work and a still-authorized, independently verified old target. If a source is withdrawn, stop affected use immediately. Test these rules [with real clients](evaluation.md#two-agents-on-disjoint-scopes).

## 1. Addressing without passing the transcript

A small locator can already cross calls on a live Code Mode session. We set a 37-byte JSON value containing a source tag, `after` and `limit`, read it back, then used it in a separate `tb.hub.readWorkspaceEvents` call. The event type and originating command matched a preselected study message. We deleted the variable and verified its absence. A locator into the coordination journal is useful today. It covers that journal only. The [variable store](../../../src/code-mode/vars-operations.ts) is session-local and in memory. Never rely on its survival across reconnect, a request-scoped runtime, a worker restart or handoff.

**New exact handle.** Use `ucmem://a7/p9/v3/i2/e/e5/r1` plus a half-open byte span `[lo,hi)`. The example uses short fictional IDs. The first components identify approved authority, project, vault and immutable incarnation. The last three identify an event, opaque event identity and approved representation. A directory resolves authorities locally. Never follow a URL or arbitrary network host supplied in a handle. A handle is an identifier with no embedded privilege. Prefer a new approved destination handle to forwarding a private one.

- Keep a handle in `tb.vars` for convenience, persist the handle separately with authorized work evidence, or pass it to another agent in an allowed message. Reauthorize on dereference. Use the recipient's own binding and destination.
- A retained handle denotes one exact representation. Two reads of the same span produce the same bytes or an unavailable outcome. No alias to a later version. Version, identity, size and the full view digest are checked before serving. For a short excerpt, return its own digest when permitted. No original-source digest for redacted content.
- `lo` and `hi` are integers with `0 ≤ lo ≤ hi ≤ nbytes`. Do not round UTF-8 boundaries or cut a grapheme and claim it is intact text. Default to base64 for arbitrary spans. A text request at an invalid boundary returns `BYTE_BOUNDARY` with no partial text. Display helpers can request a widened authorized span explicitly.
- A **selection** is a bounded, short-lived server handle for a set of references, filter and cut. A **cursor** is a single continuation of a particular ordered query. A **live task resource** points at a revisable view. None is interchangeable with an exact evidence citation. Reopen a selection by reissuing its filter after expiry. A later cut may differ.

### Example handoff

```json
{
  "schema": "uc.memory.citation/1",
  "ref": "ucmem://a7/p9/v3/i2/e/e5/r1",
  "range": [16, 47],
  "purpose": "Compare the observed unit with the pinned invoice contract",
  "observedUnder": "manifest-7"
}
```

The range contains 31 bytes. The sender checks that sharing the reference and purpose is permitted. The recipient can lose access between link creation and read. A team handoff uses an authorized publication that already has a shared ID. Outside the approved audience the sender omits the citation entirely.

## 2. Transport, binding and error model

Start with a local authenticated sidecar on an owner-only socket or a stdio adapter. For shared use require [project authority](storage.md#1-custody-and-trust), authenticated transport, device revocation and per-operation grants. Bind the client out of band to principal, project, session, child, run, task, allowed purposes, destination, source roles and expiry. Separate human administration, host capture, read-only clients, claim reporters, importers, publishers, deletion workers and evaluators. A launcher binds a host. An agent-supplied JSON field cannot elevate it.

- Negotiate `uc.memory/1` before calls. Return explicit capabilities including body classes, query dialect, maximum page sizes, host observation coverage and support for state delivery. Major version mismatch withholds the affected surface. Ignore additive optional fields only when they cannot alter policy, identity, fidelity, order or interpretation. Reject unknown mandatory features.
- Each call has `schema, requestId, op, params` and optional `view`. Use random opaque IDs. The authority supplies context. Reject duplicate keys, unknown privileged fields, path-like IDs, oversized messages, non-finite numbers and lossy integers. Encode long counters as decimal strings. Use UTC instants for display. Internal lease and expiry checks use authority clocks.
- Mutation retries reuse a bound idempotency key for the exact logical input, with a deterministic response receipt. A changed payload conflicts. Receipt replay still checks current privileges. One mutating memory operation per Code Mode invocation. No combined write to memory and the Hub, no auto-acknowledgment and no cross-service atomicity assumption.
- Each successful read returns `requestId, schema, view, asOf, items, coverage, next?, truncated, warnings`. A view binds reader, destination, vault incarnation, policy and retention epochs, cut, filters, projection versions, sort, earliest relevant expiry and execution pins. Return only opaque tokens. No raw head counters or device paths. A fresh request has no implied snapshot until the broker supplies one.
- Bind cursors to canonical filter plus parameters, method, sort, reader, view and last key, with a proposed 60-second expiry. Use a bounded snapshot lease or materialized references. Never hold an unbounded SQLite read transaction for a stalled caller. A changed authorization or expired cut invalidates the whole continuation. A fixed cut permits no reordering by later writes.

| Condition | Observable behavior |
|---|---|
| Wrong binding or disabled feature | `UNAUTHENTICATED` or `UNSUPPORTED` before operating. No object lookup. |
| Specific target missing, denied, wrong audience, retired, expired or withdrawn | Same `UNAVAILABLE` response, with no digest, existence signal or substitute. |
| Authorized view invalidated or expired | `STALE_VIEW`. Discard unreleased results, request a new cut. |
| Invalid parameters, oversized span, malformed or disallowed query | `INVALID`, `LIMIT`, `BYTE_BOUNDARY` or `QUERY_REJECTED` as applicable. Validate target-independent errors first. No raw engine errors or table inventories. |
| Incomplete source or stale projection | A positively labeled partial result if safe. `INCOMPLETE` for a request requiring full coverage. No active boost. |
| Intake retry collision, hole, expired lease or stale authority | Private writer outcomes `KEY_REUSED`, `RESYNC`, `FENCED` or `REAUTHORIZE`. No cross-reader diagnostics. |
| Overload, timeout or unavailable authority | `BUSY` or `UNAVAILABLE`, bounded backoff. No claim that nothing matched. |
| Uncertain mutation after interruption | Check receipt by original key. Do not guess a new key, repeat an external action or treat timeout as proof of failure. |

## 3. Operation catalog

Use one service contract across native tools and a proposed `tb.memory` adapter. Expose only operations enabled for the current principal. Stable tool discovery remains independent of personalized suggestions. Management operations are separate from the agent catalog.

| Agent operation | Required inputs and options | Output and semantics |
|---|---|---|
| `capabilities` | Requested major, optional feature list | Negotiated limits, roles, host coverage and disabled paths. No secret configuration. |
| `describe` | Logical table or event family, optional version | Authorized columns, meaning, units, example safe queries, completeness limitations. |
| `sessions` | Approved audience, optional actor, scope, task, run, after / before, cursor | Bounded summaries with source, declared start / close, coverage, approved labels and session refs. Include authorized unassigned sessions. |
| `turns` | Session ref and optional turn bounds | Ordered turn refs, member event refs by available order, step metadata and incomplete-call markers. Never splice different hosts into one turn. |
| `search` | Literal terms, optional kinds, scope, contract pins, date, session or selection, sort, limit | Snippets tied to exact spans, fidelity, provenance and rank within the authorized view. A result can cite a report without asserting it true. |
| `read` | Event ref, optional `lo,hi`, encoding, maximum bytes | Verified bytes with returned range, total admitted length, digest when permitted, fidelity, timing, role, scope and authorized links. Metadata-only reports cannot be opened as if complete. |
| `neighbors` | Event ref, relation set, direction and bounds | Authorized nearby source positions or causal neighbors, labeled as such. Bound traversal and report truncation. |
| `select` | A structured filter or bounded query, optional named projection | Opaque frozen selection, page, expiry and completeness information. No persistent grant. |
| `query` | Restricted SQL, bound primitives and a chosen search window | Typed rows, view, coverage and stop reason. References can be read separately. |
| `state` | Task binding and one of `claims, entities, constraints, unresolved, changes` | Cited bounded view with epoch, scope, conflict markers and cut. No local wiki contents. |
| `suggest` | Task binding, raw query and catalog version | Separate evidence and tool cards with source refs and rank provenance. Off returns canonical raw ranking. |
| `report` | Typed observation or claim kind, statement, citations, scope, falsifier and client key | New reported event or rejection. Identity assigned by broker. Self-reports never become trusted measurements by assertion. |
| `challenge` | Prior claim ref, reason kind, citations, client key | New challenge event. The validator decides impact using eligible paths. No destructive edit or promotion. |
| `coverage` | Named population, interval, kinds and purpose | Closed, partial, open, stale or unknown by eligible stream, with safe reasons. Omit private source descriptions. |

**Trusted-only surfaces.** `enroll / detach / grant / revoke`, `capture / sealStream / reconcile`, `importPage`, `publish / withdraw / acknowledgePublication`, `checkReceipt`, `rebuild / purge / restore`, and `recordExposure` use independent service permissions. Fully specified outcomes are in the [storage lifecycle](storage.md). Publication is an owner or explicit standing-rule action. An agent may draft a candidate. An exposure receipt can only come from a named witness. The separate [run registry](contracts.md) owns edition and acceptance operations.

### Code Mode sketch

```js
// Proposed adapter. Each snippet represents a separate execute call.
async () => {
  const page = await tb.memory.search({
    audience: "project", terms: ["invoice", "units"], limit: 6,
    kinds: ["measurement", "test_result"]
  })
  if (!page.items.length) return { coverage: page.coverage }
  const {ref, range} = page.items[0]
  await tb.vars.set("invoiceEvidence", {ref, range})
  return { ref, range, coverage: page.coverage }
}
```

```js
async () => {
  const {ref, range: [lo, hi]} = await tb.vars.get("invoiceEvidence")
  return await tb.memory.read({ref, lo, hi, encoding: "base64"})
}
```

A host that needs one concrete action should offer a typed operation with an enumerated argument when possible. Keep lookup, deliberate abstention and commitment distinct. Validate the chosen argument against the current manifest and tool schema at dispatch. Record parse failure separately from a valid but wrong action and from a policy veto. The [command study](lab/quality/commands.md) shows how severely a free-text grammar can obscure behavior. A forced decision in a benchmark is no reason to remove a safe abstention or inspection operation in production.

For loss of session state, use a permitted durable citation or repeat the lookup. A task may save selected citations in its authorized output. Do not save a personal cursor in a shared message.

## 4. An inspectable SQL surface

Offer the simplest tests of the SQL-memory hypothesis first. Allow schema discovery, literal search, bounded joins and exact ranges. The tables below form a **logical query contract**. No arbitrary SQL reaches the broker database. The [layout](lab/contract.sql) uses different physical keys.

| Logical relation | Initial columns, subject to policy |
|---|---|
| `sessions` | `session_ref, actor_ref, host, run_ref, started, closed, coverage` |
| `turns` | `session_ref, turn_ref, first_ordinal, last_ordinal, status` |
| `events` | `ref, session_ref, turn_ref, step_ref, call_ref, ordinal, observed_at, kind, provenance, fidelity, scope_ref, run_ref, text` |
| `links` | `source, relation, target` |
| `claims` | `ref, subject, predicate, object, status, scope_ref, expires` |
| `coverage` | `session_ref, kind, interval_ref, state, reason` |

Ordinals are dense **within the exposed source view**. They order eligible items in a session. They cannot be subtracted to count concealed events. `text` is a bounded approved excerpt with a separate explicit fidelity. Include only authorized, non-sensitive metadata. Aggregates count displayed records in the selected cut. An incomplete window cannot prove absence. A worker cannot ask about the database’s hidden structure.

```sql
SELECT e.session_ref, e.turn_ref, e.ref, e.fidelity
FROM events AS e
JOIN sessions AS s ON s.session_ref = e.session_ref
WHERE e.kind = ? AND e.scope_ref = ?
ORDER BY e.session_ref, e.ordinal, e.ref
LIMIT 25
```

```sql
SELECT l.source, l.target, e.kind, e.fidelity
FROM links AS l
JOIN events AS e ON e.ref = l.target
WHERE l.source = ? AND l.relation = ?
ORDER BY l.target
LIMIT 25
```

**Worker boundary.** First materialize the entire allowed window or a declared partial selection under the authorized cut. Copy only typed values into ordinary tables in a fresh ephemeral database owned by a disposable worker with no project filesystem, credentials, network, extensions or access to the source connection. Use a fixed schema and prepared insertions. Disable disk spill and shared cache. Separate scratch files, crash handling and process limits from the project broker. If the platform cannot enforce those limits, offer structured operations only.

**Statement contract.** One parsed read-only SELECT over those tables, bound values, approved joins, ordering, grouping and a positive allowlist of deterministic functions. Initially allow `count, min, max, length, coalesce`. Reject recursion, unbounded expressions, extra statements, introspection, writer opcodes, transactions, virtual tables, unapproved functions, table-valued extensions, PRAGMAs and attachment. Enforce during preparation with [SQLite's authorizer](https://www.sqlite.org/c3ref/set_authorizer.html), cold statement caches, read-only execution, resource caps and an external deadline. Follow [SQLite guidance on untrusted SQL](https://sqlite.org/security.html). A string prefix test is insufficient. Verify errors, release checks and projections under differential testing. [snapshot.py](lab/snapshot.py) tests a subset without an OS sandbox. It is unsuitable for user queries.

### Proposed starting limits

| Surface | Initial ceiling per request |
|---|---|
| Selection / query input | 2,000 admitted events and 4 MiB scratch input. Require narrowing or partition before a larger operation. |
| SQL | 4 KiB statement, 32 bindings, expression depth 20, at most 4 joins, 50 rows, 16 KiB result. Fail a limited aggregate as a whole. |
| Worker | 64 MiB, 100 ms CPU and 500 ms wall, fixed instruction budget, two active per reader, eight per broker. Cancel and recycle on excess. |
| Search and links | Default 8, maximum 50 hits, snippets up to 256 approved bytes each. Two hops or 64 nodes by default. |
| Exact read | Up to 64 KiB approved bytes per page with exact adjacent continuation. |
| Automatic context | At most 512 tokens and 4 KiB per packet before a separate suggestion allowance. No partial claim. |

Keep limits centrally versioned, report termination explicitly and treat tuning as an experiment. A timeout, missing ranker or inaccessible reference may still leave the canonical session and exact-read surfaces available.

## 5. Recursive investigations across a large archive

The address space may outgrow a context window. Each call, child and reduction remains bounded. A new investigator could ask “Did every team that tested currency c2 independently confirm the same rounding error?”

1. List authorized sessions and group the bounded selection by pinned currency edition and source. Record the cut, closed intervals, exclusions and unknowns. Keep the selection handle outside the model.
2. Iterate permitted windows by key. Produce candidate exact spans with source and run provenance. Split a heavy window by time or session. A shared observation can occur in several sessions.
3. Optionally delegate only the minimum authorized sub-selection, a fixed question, output schema and a fraction of the remaining budget. The child has its own identity and context, no wider permissions, no extra tools and no right to republish. A model invocation requires separate destination approval. If unavailable, return a programmatic reduction and open questions.
4. Child returns `answer, citations[], originRefs[], conflicts[], missing[], cost`. The parent reopens exact evidence, checks consistency, folds duplicate origins and records disagreement. Discard ungrounded claims. A child report is itself a report.
5. Stop at budget, repeated selection, stale scope, failed authorization, unresolved evidence or a satisfied proof criterion. Return a coverage statement and resumable handles, never a fabricated universal answer. Restart with a fresh cut if a live decision requires current evidence.

Proposed starting budget per investigation is depth 2, four child calls total, two in parallel, 20 read operations, 256 KiB exact bytes, 8,000 combined model input tokens for delegated evidence and a controller deadline. Enforce a shared remaining budget with reservation and child cancellation. No child can reset it by changing sessions. Log actual usage, incomplete subtrees and withheld destinations separately. This is the [RLM](https://arxiv.org/abs/2512.24601) part of the design beyond simple address passing.
