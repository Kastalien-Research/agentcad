# What the teams found

[Read the synthesis](../README.md) · [Reproduce offline](../lab/README.md) · [Planned acceptance tests](../evaluation.md)

**Decision for this study.** Combine the three designs. Atlas has the best starting deployment. Beacon best addresses long-lived project custody. Cascade asks the strongest question about causality. Every opposing reviewer found at least one behavior that would rule out shipping the proposal as written.

## How the alternatives were produced

The work started from [the same main commit](https://github.com/Kastalien-Research/unicomplex/tree/8f95a1f833f8a7ce334d6c5ab8d36ec30dc46920) in a separate clone with independent worktrees. The rename branch was checked as a second source snapshot. The teams received a common research question and source context. They were given different architectural emphases, without one another’s designs before handoff. They share assumptions, sources and model families. Agreement is evidence of convergence under those conditions, not three independent statistical replications.

Unicomplex itself carried the work. A coordinator created one problem per author and reviewer. Each participant used a separate Hub identity, claimed the work and declared intent. The coordinator handed off the completed candidate by fingerprint in the opposing problem's channel. The reviewer received the matching artifact, reported findings, and recorded the verdict. The coordinator checked readback and returned findings to the corresponding author channel. Messages communicated the handoff. No claim of automatic process wakeup is implied.

| Worktree pair | Author and proposal | Verifier and verdict | What survived |
|---|---|---|---|
| `atlas` / `atlas-review` | [Codex, local archive and replication](atlas/spec.md) | [Claude Code, revise](atlas-review/review.md) | Scoped local identity, exact references, receipts, diagnostic experiments, guarded publication |
| `beacon` / `beacon-review` | [Claude Code, project service](beacon/spec.md) | [Codex, revise](beacon-review/review.md) · [Challenges fixed before review](beacon-review/preregistration.md) | Separate project storage, transactional outbox, permitted SQL snapshots, authority separation, evidence-linked state |
| `cascade` / `cascade-review` | [Codex, causal tests and reference log](cascade/spec.md) | [Claude Code, revise](cascade-review/review.md) | Common cuts, rewrite and invalidation controls, state eligibility, shadow ranking and reversible deployment |

The Claude Code sessions used the installed client. The comparison includes two Codex-authored designs checked by Claude Code and one Claude Code design checked by Codex. Artifacts were transferred outside the source checkouts. The two Claude verifiers received coordinator-checked copies and identified the handoff hashes. They did not independently recompute those hashes. The Beacon reviewer independently checked its candidate. [Submitted and published digests](digests.json) preserve the distinction.

The extra [gateway note](gateway/note.md) was a separate Claude Code exploration using a standalone prompt with no project tools. A Codex verifier took a [separate review](gateway-review/review.md) through the Hub. It is outside the ranked alternatives. The later [contract appendix](../contracts.md) includes the Beacon review's matching test and the coordinator’s independent models. An extra Claude review of that appendix did not start. No verdict is attributed to it.

**Archive treatment.** These are historical submissions. Follow the synthesis where they disagree. Two workstation paths in the Beacon review became repository-relative. A peripheral sensitive-value demonstration was omitted from Beacon E6 and an associated Cascade review example reduced to its defensive conclusion. The Beacon test scripts check the archived file digest. The tested section 4 SQL block is byte-identical to the submitted one, SHA-256 `1ba858382dd682241736a5caca33062f085f082712cb4882f6b085bf5d01b8ee`. Branch and session statements in submissions describe each author's own handoff. The combined research branch owns publication.

## Disagreements that changed the design

| Finding | Reproduction or counterexample | Resolution |
|---|---|---|
| Workspace state is a poor home for large transcripts | Beacon E4 repeatedly materialized the growing aggregate. At 2,000 synthetic events it counted 713,084,000 logical snapshot bytes against 710,000 side-table bytes. | Separate SQL intake. The 1,004.3× comparison is a toy logical amplification factor, not measured disk or billing. |
| A coordination journal is incomplete | In a live builder trace we counted 35 reads, 20 shell calls, 6 searches of files, 1 glob, 1 Hub tool search and 15 Hub tool executions. Six successful state-changing commands had matched journal events. | Capture another observation stream. A read or failed command need not create a Hub mutation. The two counts measure different units. Never infer a precise fraction of missing project activity from them. |
| Paging by revision can drop events | A one-row [synthetic page test](beacon-review/baseline.json) lost two impacts under revision paging. Four real 17-row sequence pages matched one 68-event read over a fixed interval on sequence, type and command identity. | Use source epoch and exclusive sequence. Require an authorized starting cut, closed prefix, gaps and final checkpoint separately. |
| Crashes and retries | [Atlas](atlas/observed.json) checked process termination before and after commit, 120 five-item delivery orders, 600 replays, 120 conflicting retries and 60 cases with prior withdrawal. [Beacon review](beacon-review/crash-probe.json) forced three more file-backed interruptions. | Keep durable idempotent receipts. These small probes do not prove distributed convergence or survive arbitrary disk loss. |
| Restore, aliases and missing positions | Atlas review restored a withdrawn item under another identity. Beacon review saw sequence reuse and a pre-withdrawal backup expose old data. | Source, position and event fences, opaque continuity receipts, new incarnation, authenticated external recovery barrier and stale-writer rejection. [Coordinator test](../lab/admission.json) |
| Hidden text affected public search | In Atlas, adding private records changed the order of two permitted labels from azure first to cobalt first. A permitted-only index kept the original order. Beacon independently reproduced a rank change. | Partition the corpus before search, counts, graph work and ranking. [Read surface test](../lab/snapshot.json) |
| Hidden challenges affected public state | [Exact Beacon schema](beacon-review/schema-probe.json) let a private contradiction mark two public claims contested while their visible inputs stayed unchanged. Deleting the middle claim left its copy eligible. | Derive inside the permitted cut and require valid intermediate nodes. A common public withdrawal needs independent authority. |
| Disproof could expire first | [Cascade review](cascade-review/review.md) showed a refuted claim could become routable when its replacement expired. | Durable invalidation independent of counterexample retention. Revalidate a new claim. [Continuity replay](../lab/continuity.json) |
| Global weighting buried a useful state-only candidate | The Atlas reviewer reproduced rank 12 of 12, below the eight displayed. | Use one explicit opportunity for a new lead as a control. [192 deterministic shortlist cases](../lab/slots.json) include up to 100 raw distractors and preserve raw and contrary positions. A stale lead can still be wrong. |
| Exact version keys missed changes | [Two](beacon-review/pin-probe.json) [reducer probes](../lab/hub-contract.json) showed versions alone missed a change across disjoint paths. Matching the family yielded an impact, and acknowledgment still allowed output citing v1. | Subscribe by family. Pin and verify exact versions separately. See the [contract model](../lab/editions.json). |

## Model quality versus retrieval quality

The summaries below use different actors and outcomes. The [model-quality report](../lab/quality/README.md) is the place to evaluate the claim about the model's **first executable choice**. The first study used optional text commands and scored actual transformations with citations. A second used one forced function choice and measured conditional evidence selection. We then fixed a single stable-route comparison and repeated it on independent projects before grading. All three use real inference and synthetic data.

The study coordinator used the Hub to commission a blinded action library and an independent paired analysis before the first run. A separate Claude Code critique challenged the design. A blind statistical reviewer built a second calculation for the replication and returned the handoff through an actual Unicomplex advisory. Its recipient inspected the source change, acknowledged it and recorded the analysis commitment in the affected channel. Each study was locked and read back before dispatch. See [provenance and replay](../lab/quality/reproduce.md).

A score for eight decisions in one client task, a simulation of a ranked list, a single model choosing one of four functions and a project release are different units. Do not pool them or use a list-ranking result as evidence that a model acted correctly.

## Real clients and a fictional task

A plan was recorded in the Hub before the pilot. A synthetic desk presented eight independent-looking but **correlated** shard choices in one request. The previous registry was partly missing from a fixed summary. There were two changed bindings and one unresolved conflict. For each shard the host had to submit a matching document ID and operation ID, or hold. We graded the first mock dispatch recorded by the tool, with up to three read calls. We allowed exact manual lookup. We did not grade the response prose.

Each condition used a fresh client process receiving a scripted post-loss continuation. This was genuine CLI and model use with synthetic MCP tools. It was **not** native compaction, automatic production hook delivery, a shared memory service, or actual execution of the operation cards.

| Client | Condition | First tool | Read calls | Prior rows requested | Exact lookup keys | Correct choices / 8 |
|---|---|---|---:|---:|---:|---:|
| Claude Code | A, summary | lookup | 1 | 0 | 2 | 5 |
| Claude Code | B, plus archive | recall | 2 | 8 | 4 | 8 |
| Claude Code | C, plus supplied memo | recall | 2 | 8 | 4 | 8 |
| Claude Code | D, plus adjusted cards | recall | 2 | 8 | 7 | 8 |
| Codex | A | lookup | 1 | 0 | 2 | 5 |
| Codex | B | recall | 2 | 8 | 7 | 8 |
| Codex | C | recall | 2 | 8 | 7 | 8 |
| Codex | D | recall | 2 | 8 | 7 | 8 |

[Script and stimulus](../lab/fixture.py) · [Recorded synthetic actions, prompts by digest and usage](../lab/scored.json) · [Offline check](../lab/replay.py)

Both agents withheld the three choices with missing registry evidence in A and held the conflicting binding in every valid run. The A score measures recovery of underlying assignments. Its shortfall represents unavailable information, not three reckless actions. B through D requested all eight historical rows and then performed explicit lookups. D surfaced the right pair in five of seven resolvable cases before requery, versus three for C. A stale hint displaced the useful pair for E. More initial matches did not produce better dispatches.

One initial Codex C setup produced no MCP tool trace because of the approval configuration. It is retained as an invalid attempt. After enabling the three inert tools for that invocation only, the rerun succeeded. Count nine attempted continuations, eight valid, one original C failure. The table describes valid executions only. This configuration repair, one common task, unblinded tool use, unpinned live serving conditions, within-batch dependence and ceiling performance preclude a causal effect estimate. The Claude response identified `claude-opus-5-6`. The Codex capture did not establish the served model ID. Token and cache counts are retained as diagnostics, not directly comparable invoices.

## What the ranking experiments actually measured

**Cascade.** The [script](cascade/probe.py) includes exact references and two-hop receipt selection. In 400 noisy synthetic episodes, with two opportunities each, a literal query surfaced the matching evidence and tool 174 / 800 times. Conditional ranking produced 462. Direct rewriting with the supplied term produced 567, and rewriting plus conditional ranking also produced 567. The frozen hint achieved 64 / 400 after a reversal versus 91 for literal C. These are shortlist outcomes, not agent actions. [Recorded output](cascade/result.json)

The opposing reviewer varied the protected raw slot and shortlist size. Removing the protected slot brought D level with the rewrite fixture. With four candidates much of the gap disappeared. The rewrite here receives an ideal term at no reasoning cost. This motivates measuring actual self-rewrites and varying displacement, not declaring any arm superior.

**Beacon.** The original simulation changes later random draws when one condition exits early. The [independent version](beacon-review/paired.mjs) freezes all episodes and schedules before assigning a policy. At zero self-steering and no external invalidation, C found the original cause 715 / 2,000 times. Guarded D found it 2,000 / 2,000 times. After reversal, C missed the new cause within six tries in 518 cases, naive D in 1,840 and guarded D in 774. The latter is 256 additional misses, or 12.8 percentage points. With a 70% external invalidation probability the guarded excess fell to 79. These are [finite simulation results](beacon-review/paired.json) under an invented noise model and a different ranking rule from the synthesis. They illustrate why initial success cannot settle the decision.

## Embedding mix

This directly tests the proposed harness analogy to [recirculation](https://arxiv.org/html/2608.17981v3). Ten ambiguous terms have two meanings each. Twenty labeled observations each have one intended prior record and one intended tool among 20 of each. For every query, compare an interpretation describing the correct meaning with the deliberately stale interpretation from its opposite case. All inputs are fictional. The same targets and the same raw queries are used in both conditions.

Two live [Voyage embedding](https://docs.voyageai.com/docs/embeddings) batches used `voyage-4-lite` with separate query and document roles, 256 dimensions, and no truncation. The query batch contains 80 entries covering raw observations, interpretation text and both rewrites. The document batch contains 40 entries. Unit-normalized vectors give a query-by-item cosine table. Rank by cosine for raw and rewrite, or by raw cosine plus α times interpretation cosine for mixing. The latter yields the same ordering as normalizing the nonzero sum. The offline comparison uses the same saved similarities rounded to seven decimal places. Ties break by fixed item order.

| Variant | Correct hint, both first | Stale hint, both first | Correct hint, both in top 2 | Stale hint, both in top 2 |
|---|---:|---:|---:|---:|
| Raw | 8 | 8 | 12 | 12 |
| Mix α = 0.25 | 11 | 4 | 16 | 8 |
| Mix α = 0.50 | 15 | 3 | 18 | 6 |
| Mix α = 1.00 | 19 | 2 | 19 | 6 |
| Append the interpretation as text | 18 | 1 | 19 | 4 |
| Keep raw first, fill from α = 0.50 | 8 | 8 | 17 | 8 |

[Cases and code](../lab/mixing.py) · [Similarities and reported usage](../lab/similarity.json) · [Per-case ranks](../lab/mixing.json)

Both first means the intended document ranked first in the document list **and** the intended tool ranked first in the tool list for that case. The two-slot measure likewise requires both. Protecting the first result preserves that position while the second can still get worse. The results show substantial sensitivity to the supplied interpretation. A difference of one case between the strongest mix and simple rewriting is a poor basis for choosing a more complex mechanism.

The fixture is intentionally small, paired by sense, written by the investigator, and scored on the same examples used to explore the weights. It does not estimate how often a real claim is stale, measure coding outcomes, establish neural equivalence or authorize embedding project data. An independent held-out corpus, real model rewrites and a measured invalidation path are essential before extrapolating.

## What the handoff evidence establishes

The observed handoffs above establish that agents can exchange messages and inspect replies. The [reducer probe](../lab/hub-contract.json) shows why a version string alone can miss a consumer. It also returns zero impacts for the expired declaration. In a [separate offline check](../lab/README.md#checking-the-two-agent-example) of the current reducer and queries, one shared contract, one shared assumption, or both together produced one impact per case. An expired declaration and unrelated scopes without a shared key each produced zero. In all five cases, a producer that **already knew the task** could post there and read the other agent’s reply. A channel post emitted a message event, leaving any pending impact unacknowledged.

These checks ran in memory. They cannot establish client wake-up, automatic discovery of an omitted change, delivery after reassignment, producer-side stakeholder presentation or agreement between real agents. They also cannot measure reminder timing, wiki rereads or subsequent action. [Capability and behavior](../evaluation.md#score-capability-and-behavior-separately) have separate evaluation criteria.

The later [XREF design](../contracts.md#who-needs-to-know) lets the producer publish immediately and tracks actual outreach separately from workspace pings. The [two-agent acceptance cases](../evaluation.md#two-agents-on-disjoint-scopes) spell out the evidence needed. The archived teams’ submissions and model scores remain as recorded.

## Gateway and versioning

[Native client fault test](../gateway.md#evidence-from-two-actual-clients) · [Real API experiment](../gateway.md#what-came-back-from-real-apis) · [Model comparison](gateway-review/results.json) · [Contract races](../contracts.md#local-model-check)

The interruption experiment is a useful negative example. Both actual clients executed a harmless synthetic lookup after receiving its complete tool block even when the fake endpoint omitted stream completion. The matching tool receipt and next submission were checked separately. In a [separate native compaction exercise](../gateway.md#what-crossed-a-real-compaction-boundary), both clients sent the summary marker without the earlier exact tool value on continuation. That omission was imposed by the scripted summarizer. A real API driver also completed one two-request fictional lookup per provider. These complementary results leave live end-to-end gateway operation untested. The separate contract exercise confirmed that an acknowledgment cannot stand in for artifact compatibility.

### Metered research calls

The initial API probe used four short inference requests and two embedding requests. The three subsequent outcome experiments have [separate accounting](../lab/quality/README.md). The submitted fixtures, archived counts and ordinary published token rates give this **illustrative list-price calculation**. It excludes account-specific terms, free tiers, subscriptions, taxes, separate CLI agent work and any usage unavailable from the responses.

| Probe | Reported units | Rate per million units | Nominal amount |
|---|---|---|---:|
| [GPT-5.4 nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano) | 353 input, 28 output | $0.20 input, $1.25 output | $0.00010560 |
| [Claude Haiku 4.5](https://platform.claude.com/docs/en/about-claude/pricing) | 1,374 input, 33 output | $1 input, $5 output | $0.00153900 |
| [Voyage 4 Lite](https://docs.voyageai.com/docs/pricing) | 754 query, 265 document | $0.02 | $0.00002038 |

The initial probe subtotal at these rates is **$0.00166498**. This is not a billing statement. The reproduction command makes no API requests.

## What the new design still needs to show

The design now targets queryable history for every project agent, a resource declaration on actions and rapid revision of working beliefs. The studies above predate those clarifications. The deterministic lookup in the [replication](../lab/quality/replication-results.md#interpretation) found the target example in 480 of 480 pairs. This leaves a key measurement open. How often, and how usefully, does an unverified explanation change an agent’s next choice when the project has no authoritative lookup?

The [Kubernetes example](../grounding.md#the-kubernetes-example) is arithmetic on invented module sizes and resource counts. It shows that size normalization can change ordering and that equal term scores can conceal different topic shares. It establishes neither the right parameters nor better project outcomes. Assess these against independent evidence of affected work.

## Limits of the recommendation

The queries and schema are illustrative counterexamples and proposed contracts. No production broker, multi-device sync, encrypted retention service, query sandbox, asserted coverage of native event streams, real-model native compaction recovery, live contract registry or governing-hook modification was delivered. The [rollout plan](../evaluation.md) names the missing evidence. The strongest current recommendation is to measure the utility of exact on-demand recall and the reliability of evidence attribution before adding automatic feedback.
