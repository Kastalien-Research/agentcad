# Agent and service interfaces

[Overview](README.md) · [Storage and permissions](storage.md) · [State and feedback](feedback.md) · [Tests](evaluation.md)

The [Hub operations](../../reference/hub.md) and the `tb.vars` exercise below exist today. The XREF workflow around them and the memory interfaces are proposed. A host without the new broker advertises no memory operations. The coordination path must work with optional memory disabled. No schema here changes an existing Hub return value or adds an implicit approval.

## The producer opens the conversation

The producer owns the first agent-authored message. Unicomplex supplies the [stakeholder review](contracts.md#who-needs-to-know) at the change, carries messages both ways and shows which requests remain unacknowledged. Keep the exchange in the **affected task’s channel**. A can publish before B replies. Outreach just before or just after publication is desirable. Measure when A actually reaches out, including late or missing outreach.

**Proposed delivery mechanism.** Treat confirmed and plausible matches alike for initial delivery. A’s advance notice or message at publication can be the opening. Otherwise Unicomplex immediately sends a clearly labeled workspace notice about the change and gives A a direct way to follow up. Never represent that notice as A’s personal outreach. A delayed event or equivalent follow-up reuses the existing request. A materially different question starts a new one.

### What each agent sees

A changes pricing from cents (c2) to decimal units (c3). B maintains invoice import. Their files are disjoint. The names and messages below illustrate the proposed experience.

> **A sees during publication** — B owns invoice import and consumes amounts in cents. Currency c3 changes the unit. Open the invoice channel to review the conversion.
>
> **A → B** — I’m releasing c3 for decimal amounts. Where c2 returned 1250, c3 returns 12.50. Your importer divides by 100. Can this release keep using c2, or should we migrate together?

The first ping goes to B immediately, even if the only evidence is that B opened A’s pricing document. In that case label the dependency as possible and ask whether B uses the changed field. B can reply “Doesn’t apply, we only import customer names.” That stops the reminders for this request. It grants no permanent exemption from later changes.

For a confirmed dependency, three responses illustrate the distinction between contact and action.

**Receipt only.** B replies, “Seen.” A can see the acknowledgment. The reminders for this request stop, even if B never changes the importer. The original question may remain unanswered in substance. Measure subsequent behavior before deciding whether further intervention is worthwhile.

**A single reply can also resolve the issue.** B replies, “We’re shipping against the still-supported c2 endpoint. I checked the invoice target and its units test. No change for this release.” B includes the test result and records `not_applicable` for this c2 release if there is a matching impact. A reads the reply and checks that the proposed release really retains c2. A separate round of chat adds nothing if the question is settled.

**A disagreement needs a decision.** B replies, “We switch endpoints on Friday. Removing the division now would break Thursday’s invoices.” A wants to retire c2 today. B needs it until Friday. They settle on keeping c2 available through Thursday while B adds an adapter that divides only c2 amounts. Both confirm the cutover. B posts a test showing that c2’s 1250 and c3’s 12.50 produce the same invoice total. A checks the result and confirms the endpoint schedule in the same channel. If the owners understand the conflict and cannot agree, send their alternatives and consequences to the user. Keep the dependent decision open and relay the ruling back into that channel.

### When a request arrives

A request is an addressed message asking for acknowledgment or a response. Apply the same rule in either direction. A reply can acknowledge an earlier request and raise a new question. Receipt alone never starts a reciprocal chain of reminders.

1. **Ping immediately.** On arrival of a directed request, dispatch a targeted interruption to the recipient. Do not wait for the next XREF scan. For a change whose owner has not yet made contact, the workspace notice starts this schedule. Record dispatch, delivery if observable and any transport failure. Reconcile outstanding requests on reconnect.
2. **Repeat while unanswered.** Use one schedule per request, recipient and assignment. During the configured reminder window, ping at successive intervals while acknowledgment is absent. Each ping points back to the same message. Keep transport retries separate from deliberate reminders. On restart, recover the schedule and avoid a burst of missed pings.
3. **Stop at acknowledgment.** A receipt from the intended current recipient that identifies this request is enough. An attributable reply, including “doesn’t apply,” also counts. Acknowledging one request cannot cancel another. Check for acknowledgment before every dispatch. Cancel future pings for that request as soon as the acknowledgment is recorded. A duplicate event, a restart or a missing follow-up must never restart that schedule. A ping already in flight can arrive late.
4. **Keep timeouts honest.** If the window elapses without acknowledgment, show the request as unacknowledged. Preserve it for reconciliation and allow a late acknowledgment. A timeout never signals agreement or a substantive conflict. The interval, window length and handling of a still-silent recipient after that window remain configurable design choices.

**Example with a test clock.** Suppose the interval is 30 seconds and the window is two minutes. A request arrives at second 0. B gets pings at 0, 30 and 60. B acknowledges at 65. There is no ping at 90, even if B takes no further action. These values illustrate the rule and set no product defaults.

A channel write, a host delivery receipt or a wake-up alone cannot speak for B. A simple attributable reply can stop reminders. The existing Hub operation `acknowledgeImpact` records an impact disposition, which can have consequences for task completion. Never call it just to silence reminders. Correlate the reply by recipient, assignment and request ID. Use an explicit receipt action or a reply linked to the request. A word such as “seen” found in an unrelated message cannot stop the timer.

### Reread the wiki before the next change

**Design extension for wiki-enabled projects.** B received the billing wiki. A new message directed to B about billing arrives and remains unanswered. At B’s next attempted edit or deletion in billing, hold the operation and deliver the current governing context again, even if the wiki revision has not changed. An unrelated edit may proceed under its own checks. Normal pings continue independently.

For example, B receives the invoice wiki at message position 17. At 18, a question about invoice units arrives. At 19, B attempts an invoice edit. If 18 is still unacknowledged, B gets the current wiki again before the edit can proceed. If B already acknowledged 18, that question adds no hold. If B instead edits an unrelated module, the invoice check waits for the next invoice change.

The existing [Decision Wiki contract](../../reference/decision-wiki.md) and [D-0010](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/decisions/D-0010.md) govern the initial delivery. The following mechanism is proposed for the additional read.

1. **Remember the last complete delivery.** For each project, worktree, agent, session, context epoch and module, retain the delivered decision revisions and the recipient’s ordered message position covered by that read. An agent’s first change still requires full delivery. Another agent’s receipt cannot substitute.
2. **Check at the edit boundary.** Resolve all modules touched by the attempted operation. Find messages addressed to this recipient that map to those modules, arrived after their last covered positions and still lack acknowledgment. Map the request to B’s affected module through its task, governed path or contract reference. A’s changed file may be in a completely different module. A broadcast, an unrelated module or another recipient’s message cannot trigger this rule.
3. **Hold and refresh.** Hold concurrent attempts affecting those modules. Deliver the complete current wiki context again, including globals, overlaps, full rationales and reversal conditions. Surface relevant pending messages separately with their authors and reply routes. Channel text has no governing authority. Refresh even when the decision content is identical.
4. **Recheck before release.** Advance coverage only after complete delivery into this agent’s context. Check again for replaced decisions and newer pending messages before permitting a retry. A message arriving during delivery must be covered before release. If the scoped check is unavailable, expose that failure and retry the affected check rather than silently claiming a fresh read.

**Proposed behavior at the edges.** One read can cover multiple pending messages for that module. The same unanswered message or another ping for it does not force repeated reads on every edit. A new message can. An acknowledgment before the attempted edit removes that message as a trigger. An acknowledgment during a held read does not bypass completion. Compaction clears the prior context receipt. The original first-edit rule still applies.

The reread itself sends no acknowledgment, stops no reminders and never forces B to reply or prove further action before the wiki hold can clear. Independent authorization, existing blocking impacts and release checks still apply. Keep shared Stop behavior and local wiki custody intact. See the [client checks](evaluation.md#decision-wiki-is-a-release-veto).

### Mapping onto the current Hub

1. **Declare and discover.** B can use `declareWorkIntent` for its task, including the stable family or shared assumption even when paths differ. The proposed registry also records persistent XREFs. An authorized indication of possible use can trigger a notice without a live declaration. A sees the permitted owner, affected work, the property it uses, proposed change, urgency, suggested check and channel action. Revalidate ownership and scope before sending.
2. **Report once.** A calls `recordWorkChange` with actual scopes, any shared family in `contractRefs`, relevant `assumptionIds`, kind, concise summary and `advisory` or `blocking` severity. Correlate the returned change and impact IDs with the source revision or publication. Use `listImpacts` and the matching records to confirm actual targets, problems, generations and reasons. Preserve extra affected work discovered by either path.
3. **Open.** A uses `postMessage` on each affected problem to open or follow up on the exchange. Include what changed, why it matters here, the proposed next step or question, the relevant revision and an authorized evidence locator. Link the exact change and any real impact when available. For advance notice, use a stable proposal ID and link the eventual publication separately. Record the returned message ID. The harness may dispatch an opening authorized by the producer. Preserve its initiator and the actual sender. Keep automatic workspace notices separate from messages attributed to an agent.
4. **Receive and assess.** B reads the opening with `readChannel` and can acknowledge the addressed message immediately in that channel. For a Hub impact, B checks the matching `listImpacts` entry and finds the exact `work_change_recorded` event via `readWorkspaceEvents`, paging by sequence. Only the targeted agent uses `acknowledgeImpact` with a reasoned `accepted` or `not_applicable` disposition. An undecided impact can remain pending after receipt.
5. **Return the result.** A follows the same channel for replies, including after restart. Match the author, task, change and referenced message before crediting a response. For a negotiated outcome, preserve both parties’ confirmation of the same terms or the user’s ruling. Record responsible owners, work and checks. Each owner reports its result. A verifies the return. Where work changes, read back the output and actual evidence, cite the real `sourceImpactId` for an accepted impact, and report any new material downstream change.

The [existing handoff instructions](../../../skills/impact-handoff/SKILL.md) cover a recipient with a real impact. A producer may also find a durable dependency with no matching live intent. Retain the obligation, use the assigned problem’s channel when permitted and correlate by the exchange ID. Never invent an impact ID, issue a false acknowledgment or silently reassign an old agent’s impact. If that impact still blocks work, keep the hold visible for authorized reconciliation.

### Delivery and recovery

**Delivery objective.** Both agents can send and receive. Expose an unsent notice, queued dispatch, stored message, attempted ping, confirmed acknowledgment and substantive resolution as different facts. Reliable delivery uses retries with duplicate suppression. An unreachable channel for an authorized pair on a supported path is a capability failure. Silence alone cannot identify the cause.

| Evidence available to the producer | What it establishes | What happens next |
|---|---|---|
| Affected task identified | A should reach out. | Show A the channel action. Record whether and when A initiates contact. |
| Authorized dispatch queued | The harness owes a send. | Dispatch or retry. Expose any missing owner or route. |
| Message ID read back from the target channel | The intended text is stored under the expected author. | Seek receipt. A wake request alone gives no proof of client receipt. |
| Bound client receipt, if observable | The intended client received the identified message at that boundary. | Await the recipient’s own reply. Unknown receipt remains explicit. |
| Recipient acknowledgment or attributable answer | This request was acknowledged. | Stop its reminders immediately. Track any decision or follow-through separately. |
| Recorded disposition or agreement returned to A | Both sides can inspect the selected course. | A checks the outcome. Verify changed outputs and eligibility independently. |

**Identity and retries.** Give each change a stable source identity shared by the report and the [independent source check](contracts.md#poll-the-reference-and-listen-for-events). Key one logical exchange by project, that change and affected responsibility. Keep distinct tasks separate even for the same agent. Each exchange retains the assignment generation, producer, current recipient, channel, publication if any, Hub IDs, message and reply IDs, review status, next retry, escalation and result evidence. Use distinct identities for the exchange, each request needing a response, and each scheduled ping. Give a reminder the same request ID and a new interval number. A new material revision gets its own review. A stale reply cannot close a later revision.

Persist the obligation at publication even if A has not sent a message. For other observed changes, persist the obligation before advancing the source checkpoint. Dispatch the producer’s authorized communication separately. Each Hub mutation uses the bound identity and a fresh `command.id` per logical operation, reusing it with identical content on ambiguous retry. Re-read before retrying an uncertain effect. A duplicate wake resumes missing steps. It must never repeat an edit or decision. Revalidate permissions and ownership on every delivery. A successor gets the outstanding question under a new assignment, preserving the old thread where permitted.

**Example of correlation.** For publication `p91` and invoice task `invoice-7`, link exchange `x5` to A’s opening `m1`. B’s reply `m2` cites `x5` and `m1`. A checks the stored `m2` author against the current assignment and can see the acknowledgment for `m1`. No action is implied. A later publication `p92` gets a separate exchange even in the same channel. These are illustrative identifiers in the proposed coordination record. Use the real Hub IDs and preserve links outside the plain message body. Text alone cannot authenticate the speaker.

**Race to handle explicitly.** The [current watcher](../../../plugins/unicomplex-impact/hub.mjs) polls for `impact_detected`. [Posting a message](../../../src/celld/domain/reducer.ts) emits `message_posted`. An impact can arrive before the opening, and a reply alone need not wake A. The proposed harness keeps a pending exchange, ensures the recipient has an addressed request and issues the first ping as soon as it arrives. Both ends reconcile outstanding messages independently of the impact cursor, including on resume. A premature event is no proof of message receipt. If A leaves, transfer follow-up to the current owner of A’s change or escalate the unowned route.

**Separate delivery, conduct and correctness.** A broken route is visible to A and needs repair. Measure cases where B acknowledges without taking further action. A genuine disagreement can require a user decision. A release check may still block an incompatible output under its own rules. None of these conditions grants B a veto over A’s publication. Test them [with real clients](evaluation.md#two-agents-on-disjoint-scopes).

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

Start with a local authenticated sidecar on an owner-only socket or a stdio adapter. For shared use require [project authority](storage.md#1-custody-and-trust), authenticated transport, device revocation and per-operation grants. Bind the client out of band to principal, project, session, child, run and task where present, allowed purposes, destination, source roles and expiry. Separate human administration, host capture, read-only clients, claim reporters, importers, publishers, deletion workers and evaluators. A launcher binds a host. An agent-supplied JSON field cannot elevate it.

- Negotiate `uc.memory/1` before calls. Return explicit capabilities including body classes, supported action and grounding boundaries, query dialect, maximum page sizes, host observation coverage and support for state delivery. Major version mismatch withholds the affected surface. Ignore additive optional fields only when they cannot alter policy, identity, fidelity, order or interpretation. Reject unknown mandatory features.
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
| `turns` | Session ref and optional turn bounds | Ordered turn refs, member event refs by available order, step metadata and incomplete-call markers and an option to include the approved verbatim turn window within page limits. Never splice different hosts into one turn. |
| `search` | Literal terms, optional kinds, scope, contract pins, date, session or selection, sort, limit | Snippets tied to exact spans, fidelity, provenance and rank within the authorized view. A result can cite a report without asserting it true. |
| `read` | Event ref, optional `lo,hi`, encoding, maximum bytes | Verified bytes with returned range, total admitted length, digest when permitted, fidelity, timing, role, scope and authorized links. Metadata-only reports cannot be opened as if complete. |
| `neighbors` | Event ref, relation set, direction and bounds | Authorized nearby source positions or causal neighbors, labeled as such. Bound traversal and report truncation. |
| `select` | A structured filter or bounded query, optional named projection | Opaque frozen selection, page, expiry and completeness information. No persistent grant. |
| `query` | Restricted SQL, bound primitives and a chosen search window | Typed rows, view, coverage and stop reason. References can be read separately. |
| `state` | Task binding and one of `claims, entities, constraints, unresolved, changes` | Cited bounded view with epoch, scope, conflict markers and cut. No local wiki contents. |
| `suggest` | Task binding, raw query and catalog version | Separate evidence and tool cards with source refs and rank provenance. Off returns canonical raw ranking. |
| `report` | Typed observation or claim kind, statement, citations, scope, falsifier and client key | New reported event or rejection. Identity assigned by broker. Self-reports never become trusted measurements by assertion. |
| `ground` | Bound logical action, `grounding`, optional superseded declaration, client key | Agent-authored declaration or correction with a receipt. A tool proposal can carry this field directly. Later corrections are separate events. |
| `sources` | Module or resource reference, optional relation, edition, window and cursor | Direct links with declaration, version, result and authorized provenance. Exact reverse lookup works without topic ranking. |
| `challenge` | Prior claim ref, reason kind, citations, client key | New challenge event. The validator decides impact using eligible paths. No destructive edit or promotion. |
| `coverage` | Named population, interval, kinds and purpose | Closed, partial, open, stale or unknown by eligible stream, with safe reasons. Omit private source descriptions. |

**Trusted-only surfaces.** `enroll / detach / grant / revoke`, `capture / sealStream / reconcile`, `importPage`, `publish / withdraw / acknowledgePublication`, `checkReceipt`, `rebuild / purge / restore`, and `recordExposure` use independent service permissions. Fully specified outcomes are in the [storage lifecycle](storage.md). Publication is an owner or explicit standing-rule action. An agent may draft a candidate. An exposure receipt can only come from a named witness. The separate [run registry](contracts.md) owns edition and acceptance operations.

**Grounding without another model turn.** Let a cooperating host attach the [source field](grounding.md#what-the-agent-records) in the same submission as the proposed action. Record the declaration using the logical action ID before dispatch when the host supports it. The dispatch, outcome and resulting files have their own witnesses. Keep external tool input schemas intact. A separate `ground` call is available where inline metadata is unsupported. If neither path exists, label the integration incomplete. This does not excuse dropping an observed action. Never count a suggested reference as an agent declaration or a declaration as execution.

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

Match the four cross-session operations in [Hatchery’s description](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) with `sessions`, `search`, `turns` plus exact `read`, and `query`. An authorized project reader can follow the trail across agents without knowing who investigated the problem. Preserve session and turn boundaries, other actors’ citations and the covered interval. Include failed and abandoned work. A turn window with missing content must say so. Never recreate omitted text from a summary.

| Logical relation | Initial columns, subject to policy |
|---|---|
| `sessions` | `session_ref, actor_ref, host, run_ref, started, closed, coverage` |
| `turns` | `session_ref, turn_ref, first_ordinal, last_ordinal, status` |
| `events` | `ref, session_ref, turn_ref, step_ref, action_ref, call_ref, ordinal, observed_at, kind, provenance, fidelity, scope_ref, run_ref, text` |
| `links` | `source, relation, target` |
| `claims` | `ref, subject, predicate, object, status, scope_ref, expires` |
| `coverage` | `session_ref, kind, interval_ref, state, reason` |
| `actions` | `action_ref, proposal_ref, declaration_ref, grounding_status, result, outcome_ref` |
| `action_sources` | `row_ref, action_ref, declaration_ref, module_ref, resource_ref, revision_ref, locator, property, relation, result` |
| `module_links` | `row_ref, module_ref, resource_ref, revision_ref, relation, basis_ref, mapping_ref` |

Ordinals are dense **within the exposed source view**. They order eligible items in a session. They cannot be subtracted to count concealed events. `text` is a bounded approved excerpt with a separate explicit fidelity. Include only authorized, non-sensitive metadata. Aggregates count displayed records in the selected cut. An incomplete window cannot prove absence. A worker cannot ask about the database’s hidden structure.

The action tables are proposed, rebuildable views over event records. A logical action can have several attempts and results. `result` gives the state at the cut, including `unknown` or `conflicting` if necessary. Follow `action_ref` into `events` for the complete permitted sequence. `grounding_status` distinguishes explicit citations, no source, uncertainty and missing declarations. `module_ref` includes mapping identity. See [both query directions](grounding.md#query-in-either-direction). An unresolved locator never grants access. A withheld link must not leak through a status, ID, counter or aggregate.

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
| Selection / query input | Cover the complete authorized history. Bound response pages and execution resources independently of record count and archive size. |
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
