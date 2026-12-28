# Recirculating evidence into the next decision

[Overview](README.md) · [Query contract](protocol.md) · [Versions](contracts.md) · [Evaluation](evaluation.md)

**Research hypothesis.** Given the same observation, interpretation, catalog, evidence and context budget, changing the next evidence and tool shortlist can improve the first meaningful action. The vulnerable case is a belief that used to be true. Measure recovery separately.

**Design principle.** Give a working belief the benefit of the doubt. Within the choices consistent with what is verified, it may have maximum influence immediately. Reconsider quickly when evidence weakens it. Distinguish how strongly a belief can guide investigation from its evidentiary status, the authority to act and the separate question of organizational prominence. Automatic delivery and ranking remain experimental features.

## 1. One step of recurrence

Let `O(t)` be a newly observed event, `L(t)` the authorized event cut and `S(t)` a bounded, cited interpretation of that cut. A cooperating host computes the raw query from the current observation and task, captures its approved tool inventory, then asks for the two shortlists. The model acts and new observations and reports are accepted. Their validated effects enter `S(t+1)`. When the next request is prepared the host can use this state twice. It can show the agent a compact resource, and it can condition ranking before the agent sees the next selection.

```text
snapshot current authority, pin set, context epoch, task, visible records and tools
derive S(t) from earlier permitted events, resolving constraints and doubt first
freeze one packet and a raw query for this decision
C = assemble(observation, packet, raw evidence cards, raw tool cards)
D = assemble(observation, packet, belief-guided evidence and tool cards)
dispatch exactly one assigned condition, subject to the same live gates
append observed outcomes, explicitly reported interpretations and contradictions
interrupt on relevant doubt, new constraints or withdrawal before the next choice
make new working beliefs available for the next step without a corroboration delay
```

The critical causal edge is **interpretation → ranking in a later step**. History, state injection, a model rewriting its own query, and automatic upstream selection are different mechanisms. No new inference pass on the same input is required. A change in hidden model activations cannot be observed or implemented here. The [paper](https://arxiv.org/html/2608.17981v3) suggests an experimental design space. It gives no prior guarantee about these harness effects.

## 2. A graph with an evidence trail

Use relational projections over admitted events. No new graph service is required. Rebuild projections from a named cut and version. Every exposed field can be traced back to approved sources.

| Projection | Key and content |
|---|---|
| Entity | Stable scoped ID, type, display name, aliases, resolving evidence and possible alternatives. Keep ambiguous candidates separate. |
| Fact | Subject, typed predicate, normalized value, units, observed interval, scope and evidence path. Record uncertainty explicitly. |
| Relationship | Source, predicate, target, validity interval, asserting event and source class. Keep causal, temporal, semantic and derivation relations distinct. |
| Claim | Immutable proposition, scope, candidate evidence, falsifier, observed-at and expires-at. Current status is computed. |
| Dependency | Every cited event and claim, all consumed pins, source revision, tool and validator version, observed origin, audience and policy. Reverse index provides invalidation fan-out. |
| Resource | Bounded state selected for one caller, task, context epoch, versioned projection and evidence cut. Expired, dirty or unacknowledged packets have no continuing effect. |
| Action source | Versioned [agent declaration](grounding.md), observed target, module mapping, resource and result. Distinguish explicit links and inferred topic associations. |

**Who should hear about a change?** B might have opened pricing documentation or built an importer that depends on amounts in cents. Ping B immediately in either case. Label the first as a possible dependency and the second as confirmed. Acknowledgment or a response that the change does not apply stops reminders. Resolve the current owner through the [XREF and ownership records](contracts.md#who-needs-to-know). One notice can carry several reasons. The optional ranker cannot suppress a recognized match.

The [producer’s communication obligation](protocol.md#the-producer-opens-the-conversation) survives a disabled ranker, an empty archive and a missing live subscription. A claim correction that materially changes another task prompts its producer to contact the owner. Only an authorized match may trigger contact. A retrieval score alone cannot add or suppress a recipient, acknowledge a request, record an agreement or release an output.

A background worker may propose entities or links from approved spans. Run it only if the destination is authorized, with a fixed budget, explicit model and recipe version, and idempotency on the approved source set plus recipe. Store proposals as derived reports. Preserve alternative parses and unresolved referents. A merge creates a new claim and mapping. A split or correction explicitly supersedes it. Never rewrite source events or use the graph as the sole way to locate history. Removing the worker leaves search and exact reads functional.

### Claim example

```json
{
  "schema": "uc.claim/1",
  "task": "billing-import",
  "subject": "invoice-loader",
  "predicate": "observed-unit",
  "value": "minor-currency-unit",
  "scope": {
    "project": "demo",
    "tree": "snapshot17",
    "pinSet": "manifest7",
    "environment": "fixture2",
    "toolVersion": "meter3"
  },
  "evidence": [
    {"ref":"ucmem://a7/p9/v3/i2/e/e5/r1","range":[16,47]},
    {"ref":"ucmem://a7/p9/v3/i2/e/e8/r1","range":[0,25]}
  ],
  "falsifier": "Compare a fresh normalized import with the source invoice unit",
  "validForSeconds": 900
}
```

The host binds the real task and project. The broker assigns observation identity, permitted scope, validity cap and proof class. A typed validator compares the actual spans with recognized measurement schemas. Citing a random page or setting a confidence field never validates a proposition.

## Working beliefs and verified constraints

**Example.** A tool reports an HTTP 401. The agent suspects that a proxy drops an authorization header. No second worker has confirmed this. Within its authorized scope the agent can make proxy configuration and a header-presence check its first priorities. If a trusted trace then shows the header present at the upstream boundary for this request, drop that explanation for this request before the next selection. Inspect token validity or a different cause. A trace from another environment may instead raise a question about scope. Log presence and approved facts only, never the header value.

**Proposed operational rule**

1. Resolve current permissions, governing decisions, pinned contracts, explicit user requirements, exact requests and verified facts at the relevant scope. Conflicting verified premises call for reconciliation. A belief cannot make one disappear.
2. Record a hypothesis with a subject, scope, author, basis and a check that could weaken it. The basis can be a single observation or an explicitly attributed conjecture with no independent confirmation. A missing required scope or forbidden source cannot be worked around by calling a fact a conjecture.
3. An uncontradicted, applicable working belief may direct **all discretionary choices** in the enabled experiment, including the query, proposed plan, candidate order and next diagnostic. No automatic discount applies merely for being unverified. Preserve mandatory evidence, a route for counterevidence and access to the unmodified search. Suggestions do not execute tools or confer permissions. Another agent must have access to the belief and its required premises before it can inform that agent’s work. Organizational promotion remains deferred.
4. If two plausible explanations compete, preserve both and favor a check that distinguishes them. Repetition or numbering one first cannot settle a conflict. The active investigator can explicitly choose which explanation to test. If the choice is unresolved, surface the alternatives and a discriminating check.
5. A relevant new observation, failed prediction, reasoned challenge or changed premise can cast doubt **before** conclusive refutation. Suspend the affected guidance and dependent suggestions as soon as that signal is admitted. Show the reason and the cheapest relevant check. A credible but inconclusive challenge is enough to revisit a hypothesis. It cannot overrule a verified contract. A bare label from an unrelated source cannot disable another task.
6. Recheck the claim version and dependency state at response release and immediately before a queued dependent action where the host controls dispatch. Invalidate stale packets and retry selection. For already delivered context, send the correction before further assisted use or suspend that path until a fresh context can be established. Record already dispatched effects and reconcile separately. A new test may support a revised belief with a new ID. Never reactivate the old one just because the challenge expired.

**Measure “quickly” in decisions as well as time.** Compare the admission position of a relevant challenge with the first subsequent selection, submission and dependent action. The proposed test allows zero further avoidable uses after admission at a controlled boundary. Count detection delay, propagation time, unsupported boundaries and effects already in flight separately. Run this check with the old belief in a cache, in a second agent’s context and in an outstanding tool proposal.

## 3. Eligibility and reversal

**Scope.** Match project, audience, principal and permitted purpose, task or explicitly compatible scope, entity ID, relevant files and immutable contents including dirty state, dependency editions, relevant tool schema, environment and validator version. Unknown compatibility is historical only. Keep the full manifest in provenance. A successor can reuse a fact only through fresh validation against the new manifest. New context epochs require fresh delivery. Time-of-observation, time-of-admission, effective validity and decision cut are different axes.

**Origins.** A trusted adapter assigns an opaque root for a measurement, including underlying artifact or upstream event, measurement procedure and version. Two agents quoting one journal entry, two copies in different views, agent and tool echoes, two runs of one cached result, and recapture of a suggested answer count as one root at most. If two roots share a failure cause that matters, collapse them into one evidence family. An agent cannot mint an independent root by naming another source. Unknown independence limits the evidence to a lead. Similar conclusions from different model vendors are insufficient.

**Verification is a separate test.** The earlier conservative proposal required a predicate validator and two agreeing, independent measurement families before changing a suggestion. Keep that policy as a comparison arm. Under the revised design a single relevant clue can guide the next step. A verified status still requires the predicate’s proof rule, which could be a direct authoritative measurement or independent checks. Neither a high retrieval score nor frequent repetition satisfies that rule. A contract has authority through the registry.

| Event or condition | State for this view | Consequence |
|---|---|---|
| In scope, plausible and unverified, with no applicable contradiction | Working belief | May guide the entire discretionary investigation. Show its status, basis and possible falsifier. |
| The predicate’s verification rule is met and current | Verified within scope | Constrain inconsistent explanations and show the evidence. Recheck when a premise changes. |
| New evidence raises a relevant doubt or conflicts with the belief | Questioned or refuted | Suspend its guidance immediately, present the challenge and seek a distinguishing check. A confirmed refutation creates a durable veto. |
| Relevant edition, file, tool, environment, validator, coverage or required support changes | Stale or uncertain | Disable the affected inference before the next selection. Recheck the changed premise. A missing second corroboration alone does not make a working belief stale. |
| New claim supersedes the old one | Superseded | Disable the old claim and its dependent paths. A replacement earns its own support. |
| Expiry, revoked grant, unavailable premise or partial purge | Expired / unavailable | Exclude from steering. Do not expose the existence of hidden sources. Retire cached derivatives, including copies. |

**Algorithm.** First build the allowed snapshot. Validate every intermediate node and edge, not just leaf measurements. Reject cycles, unbounded paths and unresolved references. Walk backward using memoized eligibility and collapse verified origins. Walk the reverse index for invalidations. Require every premise marked necessary for that use. An agent-reported hypothesis can guide inquiry even when the proof needed to label it verified is absent. Optional alternate witnesses may support a *new* claim. A missing prerequisite disables a dependent even if an old terminal measurement remains readable.

Controls commit before an affected projection may serve. For unresolved challenges to working beliefs, adjudicated contradictions, withdrawals, expiry-induced loss of support and supersession, persist disqualification of the old claim at least until its last possible dependent and restore horizon are retired. A contradictory record expiring must never make the old claim automatically eligible. New validation produces a new claim ID and a new dependency path. Keep the fence minimal and scoped. If it cannot be retained, retire the affected projection generation.

**A hard privacy choice.** A private contradiction can change its owner's private view. A global silent veto based on it would disclose private activity through another user’s public status, ranking or omissions. Shared state changes only from eligible common evidence or a separately authorized public control, such as withdrawal by the owner. Where a decision requires global correctness that the public corpus cannot provide, use a live authoritative check or disallow that predicate for steering. Memory cannot resolve a secret contradiction and guarantee no signal about it at the same time.

## 4. Supplying bounded state

Expose dynamic resources such as `ucmem://a7/p9/v3/i2/task/t7/claims` with sibling names `entities`, `constraints`, `unresolved` and `changes`. A versioned packet carries task, epoch, current dependency fingerprint, projection version, freshness, visible conflicts, up to four eligible claims labeled by status, cited spans and proposed checks. These resources are revisable. Exact evidence references are immutable. The optional `changes` view can point to authorized pending reviews. Trimming a packet or losing a context window leaves the operational exchange open. Prefer short normalized fields over summarizing a long transcript. Limit the packet to 512 tokens and 4 KiB, dropping whole low-priority claims. Mark omitted content without leaking private counts. Render as untrusted data outside privileged instructions.

[Model Context Protocol resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) allow host-controlled consumption. A URI, notification, MCP read, or injected text claim alone is insufficient evidence of automatic delivery. Prefer a tested host adapter at the next request boundary. For each intended delivery, distinguish built, offered, approved, included by the host, observed on a submitted request and unknown. Record actual packet identity and placement, not just a successful callback. Avoid persisting sensitive prompts for verification. A missing boundary leaves C and D unsupported on that path.

In a wiki-enabled project, leave automatic injection and steering **off** until a cooperative host can give mandatory delivery unambiguous priority and prove full independent receipt for each agent. Give the [message-triggered wiki reread](protocol.md#reread-the-wiki-before-the-next-change) the same priority. Suppress optional memory during a hold, multipart delivery, replacement, unknown gate state, capacity pressure or reset. Give the existing gate its whole required budget. A summary, a recovered citation, a gateway log, a prior session or a peer's receipt cannot unlock any edit or deletion. Apply [D-0010](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/decisions/D-0010.md) and the [direct-use workflow](../../reference/decision-wiki.md#direct-use) independently. No changes to shared Stop behavior.

### Decide whether to rank at all

A project that knows the current identity of a dependency can often skip approximate search. The [forced-choice study](lab/quality/routing-results.md) made this visible. On every stable route the previous model choice and a simple current-key lookup assembled identical inputs. Only one method required an earlier model prediction.

For a versioned query such as “show the failure for our active adapter,” route in this order.

1. Resolve the actor, project, consumption manifest, current permissions and applicable dependency scope. A changed track head alone does not change which edition the run consumed.
2. If the request contains an exact address, serve that immutable representation or a safe failure. If a qualified authoritative binding instead resolves one site or adapter, perform the bounded keyed lookup under that edition. Keep the evidence address, scope and provenance. A missing current record is a gap. Do not quietly substitute yesterday’s site.
3. If identity remains ambiguous, keep the permitted raw candidates and competing interpretations available. A current working belief can prioritize which candidate to examine first. Where identity is required for an irreversible or governed operation, return the conflict for resolution. Ranking cannot resolve authority.
4. On publication, revocation, successor activation or contradiction, re-evaluate the binding and the eligibility of its children before the next request is released. If the host cannot prove which contract was active, disable the influence. A frozen run can retain an older exact observation while a newer run must earn support separately.

Log the path as `explicit_ref`, `binding_lookup`, `raw_search`, `conditioned_search` or `unresolved`. Include reason, target dependency proof, policy version, time and a safe signal of whether the selected bytes reached the host. Never infer a match rate from the evidence the ranker selected. An evaluator with its own approved ground truth must score the displaced alternative too.

## 5. First experimental ranker

**Revised treatment.** Both C and D receive the same packet with the same working belief, uncertainty and verified constraints. Both preserve exact requests, mandatory evidence and the same independent check for contradictory evidence. In D, rank every remaining position by the current hypothesis query, admitting even one eligible working belief. Fill any unused positions in raw order. Keep the raw catalog one operation away. In C use the unmodified order for those positions. Neither arm gains more slots or broader tool access. Record displacements and the reason for every forced inclusion.

**Comparison with the original design.** Use the same frozen inputs to test two distinct factors separately. Vary which beliefs qualify, then how much of the list they can change. The prior two-measurement threshold and the bounded one-slot policy below are controls. They are no longer the proposed meaning of maximum influence.

### Shared retrieval and the one-slot control

The retrieval comparisons use a bounded candidate universe and deterministic retrieval. Freeze the observable candidate inventory and budget **before** treatment. Capture the raw query exactly. Respect explicit refs, qualified identifiers, path or version filters and exact tool choices. No reinterpretation of an explicit address. An external planner may request a fresh raw list at any time.

1. Compute the permitted raw order `R` for each lane independently. Evidence uses a literal FTS5 query, ascending BM25 score, then stable event ID. Tool discovery uses an equally filtered, deterministic local index of allowed canonical name, description and curated tags, with fixed field weights 4, 1 and 2, then name as the tie break. Only current, callable, schema-matched operations are eligible. The production [MCP tool list](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), grants, tool schemas and actual dispatch remain unchanged.
2. Use the scoped working belief selected for the investigation in both lanes. There is no mandatory waiting period for corroboration. For the corroboration-only control require the older proof threshold. If several beliefs compete, use a chosen distinguishing check or retain raw order while unresolved. Form a literal query from up to three curated terms bound to the selected claim or check. No generated operators, commands or credential-bearing fields. Rank the permitted list `H` with the same ranker. Retrieve up to 64 candidates per list. A C trial can compute a shadow H for measurement with no exposure.
3. Reserve a common place for current counterevidence or a relevant recheck tool if available, using the same independent dependency and change feed in each arm. The display has at most eight cards per lane. Fall back to raw results for unused capacity. For the one-slot control only, protect the first six raw matches in order.
4. In the one-slot control only, if `H` is nonempty and differs from `R`, consider H candidates outside that base display. Score each as `1/(4 + rankR) + 0.25/(4 + rankH)`, with a missing term worth zero and ranks starting at one. Break ties by raw rank then stable ID. Insert at most one candidate after the protected and contrary entries. Fill remaining places in raw order without duplicates. Keep the same card size and token budget as C. Label how it was found. If R is empty, label any single hint distinctly and keep the unmodified catalog accessible.
5. Disabled strength, no eligible belief or discriminating check, unchanged list, stale state or expired policy yields the same baseline result, ordering and fallback behavior where access is still permitted. Log the treatment, actual differences, displaced candidate and responsible evidence for evaluators. The agent receives no hidden experiment labels. A challenge or withdrawal arriving before packet release discards the stale result.

[slots.py](lab/slots.py) checks the earlier one-slot logic for both lanes with 0 to 100 raw matches. This is evidence about that control. An [independent reviewer](evidence/atlas-review/review.md) put a relevant state-only hit at rank 12 with a global weighted formula. It missed the eight-slot window. Reserving one place creates a measurable opportunity and a measurable displacement risk. When the state is stale, the reserved place can favor the wrong result. It cannot guarantee recovery.

## 6. Embedding variant and architecture search

The motivating analogy suggests combining an observation embedding `e` and interpretation embedding `b` in the same query space. Preserve both unchanged. With nonzero vectors, rank against normalized document vectors using

$$
q_{\alpha} = \operatorname{normalize}\left(e + \alpha \frac{\lVert e\rVert_2}{\lVert b\rVert_2} b\right).
$$

For normalized vectors use `cos(e,d) + α cos(b,d)` for ordering, since the omitted normalizer is common to all candidates. On missing, zero, non-finite or cancelling vectors, incompatible encoders or absent permission, revert to the qualified raw baseline. Never send private evidence to an embedding provider without destination authorization. Store model, dimension, preprocessing, input roles and policy version with a rebuildable index. Invalidate it on scope loss. A raw query remains available.

The [Voyage probe](lab/mixing.py) tests this on a fixed, fictional corpus. With 20 observations, the number of cases where both correct items appeared first was 8 raw, 19 with a correct equal-weight interpretation, and 2 with a stale one. Concatenating the hint with the query gave 18 and 1. Those labels were deliberately supplied. This tests rank sensitivity, not an agent's ability to infer a correct hint or act on it. See the [full comparison](evidence/README.md#embedding-mix).

Search over **one axis at a time** on training projects. Compare validator-only versus reported leads, per-result versus per-turn refresh, literal tags versus embeddings, raw plus protected slots versus rerank, retrieval versus discovery versus both, and a rewritten query with the same information. Include a no-change control. Freeze a single selection rule and failure thresholds before held-out evaluation. Record failed variants. Do not let a model tune its own held-out answers or claim that a selected best run predicts production behavior.

## 7. Recovery trace

[continuity.py](lab/continuity.py) replays two actual archive selections from the synthetic client trials through the proposed SQL layout under the earlier verification threshold. Both had read the same registry observation. The projection receives no eligible hint. Add an independent measurement agreeing on cedar and the next paired shortlist contains cedar. Supersede it with birch and the old hint disappears. Expire that counterexample and the old hint remains disabled. Fresh evidence supports birch. Remove one necessary source and the boost disappears again. Original evidence stays exact until its retention boundary.

This executable example used a small validator and two cards. It checks the older corroboration rule and removal of stale support. It cannot establish the behavior or effectiveness of the revised working-belief policy. No live model participated in the replay.
