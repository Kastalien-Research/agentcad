# Project memory and recirculation in Unicomplex

**Research specification · Producer responsibility agreed · Build and rollout pending**

The durable asset is a project history a new agent can interrogate. The research bet is that yesterday's verified interpretation can change what today's agent finds *before* it spends another model call. These two benefits can be tested independently.

**When a change affects another agent.** As the producer makes the change, Unicomplex shows them who needs to know and why. The producer starts a conversation in each affected task’s channel and can check whether the right owner replied. A clear acknowledgment can settle a straightforward case. When the consequences are disputed, both agents work through the options in that channel and return the outcome to the producer. This applies even when the agents never touch the same file.

An **external reference (XREF)** connects a piece of work to an independently maintained input. It records the property and exact version the work relied on. The workspace resolves who owns that work now. The proposed harness polls the source for changes and also uses the existing impact events to get an agent’s attention quickly. Independent checks can find recorded changes even after a missed event. A notification never silently replaces a running agent’s inputs.

[Walk through one change](contracts.md#who-needs-to-know) · [See both sides of the exchange](protocol.md#the-producer-opens-the-conversation) · [Test what happens if a message goes missing](evaluation.md#two-agents-on-disjoint-scopes)

**A measured result.** In a [fresh, locked model trial](lab/quality/replication-results.md), two workers saw the same earlier model decision. Using that decision to select one retrieved example raised correct actions from **82/240 to 103/240** when the dependency stayed fixed. That is **+8.75 percentage points** on this synthetic benchmark, pooled over two pinned snapshots, with a two-sided family randomization p of 0.0352. The gain was concentrated in one endpoint. When the dependency changed, unchecked feedback scored 72 against 85. A simple current-key lookup did better overall. The [earlier studies](lab/quality/README.md) include a negative result for an optional text command and an inconclusive first routing comparison.

**Two independent questions before a build.** Can an affected owner respond reliably when a producer changes a dependency? Can a new agent recover an earlier observation? Test the first with explicit references and the Hub, even with optional memory disabled. For the second, give an enrolled agent a private append-only SQL history of observable events and an exact, typed read. Use a verified current binding wherever one exists. Test recovery after context loss, then explicitly authorized handoff to another agent across clients and worktrees. Keep automatic feedback off by default. The unresolved question is whether it adds value beyond direct lookup and query rewriting on real work whose dependencies cannot be resolved by key.

| I want to understand… | Start here |
|---|---|
| Whether changing model context changed executable choices | [Model studies and independent replication](lab/quality/README.md) |
| What we built to investigate this and what failed | [Comparative review, actual outcomes and rejected designs](evidence/README.md) |
| Who must initiate contact and how people and agents find out about a change | [XREFs, stakeholders and change review](contracts.md) |
| How to keep a run reproducible while another team publishes a change | [Editions, manifests and adoption](contracts.md#start-use-change-release) |
| What each agent can contribute, who can read it and what can be deleted | [Capture, SQL layout, replication and recovery](storage.md) |
| How to pass an address between agents, query SQL or recursively inspect a log | [Agent and service interfaces](protocol.md) |
| How a graph, a conclusion and a counterexample affect the next retrieval | [State, active resources and recirculation](feedback.md) |
| How to decide whether to ship each part | [Delivery stages, direct-use tests and decision rules](evaluation.md) |
| What a routed model request could establish, independently of the proposal | [Optional gateway exploration](gateway.md) |
| How to reproduce the probes | [Lab guide](lab/README.md) |

This directory is the synthesized specification. Producer responsibility, in-context stakeholder discovery, a reliable two-way channel and a return path for agreement are design requirements. Polling and impact events can coexist. The particular records, intervals, release rules and transport described below are proposals for review. The independent alternatives under `evidence/` are preserved for scrutiny. Their incompatible schemas and thresholds have no authority over these pages. “Must” describes an invariant **if** the relevant part is implemented. Budgets, capacities and numerical thresholds are proposed experiment settings. They are open to calibration before a trial.

## A question the design should answer

> An earlier agent concluded invoices were in cents. A new worker in another checkout sees a hundredfold discrepancy. Who observed what, under which contract, and does that conclusion still apply?

1. The new worker starts under an immutable manifest pinning invoice i5 and currency c3. It can discover a publication for the stable currency family even while running. Live permission and governing decisions still apply.
2. It asks for earlier invoice investigations. A project query finds a retained test result, an agent report citing it, and a second agent repeating that report. An exact read opens the relevant bytes. A coverage note says an older tool invocation lacks a result.
3. The report was correct under i4 and c2. Both agents depended on the same underlying observation. The current task gets one historical lead, zero independent confirmations for c3, and an unchanged raw search. The agent can compare the old and new contracts.
4. Two fresh, independently grounded checks support a units mismatch in a particular importer. The agent submits a bounded claim with source addresses and a test that could refute it. An eligible claim can appear in the next task resource. In the experimental feedback arm only, it can also promote importer evidence and suggest a units diagnostic in the next search.
5. A new test contradicts the claim. The broker withdraws the boost, follows the supporting links to dependent claims, preserves the older observations as history while permitted, and offers the counterexample. If withdrawing the claim changes how another team should work, the agent making the correction sees the dependent tasks and opens the exchange with their owners. The original observation stays attributed to its author. A new contract requires separate adoption.
6. A future reader can ask three different questions. What was observed then? What is supported now? What may I act on now? Each has its own evidence and authority.

## What the sources contribute

- [Mozer and colleagues, *Recirculation*, sections 2 and 5.1](https://arxiv.org/html/2608.17981v3) feed later-stage information into earlier processing across sequence positions. The transferable idea is where and when feedback is applied. A harness can change subsequent retrieval, entity disambiguation and tool suggestions while leaving model weights alone. This is an analogy. It cannot reproduce a neural forward-pass intervention or inherit its reported results.
- [Kumar, *The bitter lesson for agent memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) and the [benchmark materials](https://github.com/clavia-labs/agent-memory-benchmarks) motivate exposing searchable event records and structured queries. Its cross-session interface offers session listing, FTS5 search, direct turn-range reads and SQL over the sessions and turns index. This proposal keeps that shape, then adds event identity below the turn for concurrent steps, partial results and replay. It supplies a baseline, with task-specific tuning and mixed results. It does not establish the value of cross-agent sharing, authorization or feedback.
- [Zhang and colleagues, *Recursive Language Models*](https://arxiv.org/abs/2512.24601) place long input in an external environment and allow programmatic access and recursive inference. A durable handle supports that pattern. A handle alone implements addressing. A recursive investigation additionally needs a controller, subquestions, delegated scope, budgets and grounded reduction. [IRCoT](https://aclanthology.org/2023.acl-long.557/) gives a useful nearby baseline in which intermediate conclusions guide later searches.
- The earlier Thoughtbox knowledge model had entities, observations, typed relations, temporal fields and links such as `EXTRACTED_FROM`, `CONTRADICTS` and `SUPERSEDES`. The inspected historical source was `src/knowledge/types.ts` at `85a6230`. Keep the useful relations. Make the graph rebuildable. An inferred entity merge, a summary and a relationship all need their own provenance and can be challenged. No background model has exclusive custody of the original evidence.

## Where it fits today

The three investigations started on [main at 8f95a1f](https://github.com/Kastalien-Research/unicomplex/tree/8f95a1f833f8a7ce334d6c5ab8d36ec30dc46920). We also checked the [enrollment and rename changes](https://github.com/Kastalien-Research/unicomplex/pull/33), merged while the study was running. This synthesis targets [main at cea8094](https://github.com/Kastalien-Research/unicomplex/tree/cea8094fec631b35f5805736d9b6e8333ddefe06). The coordination reducer was unchanged. Older submissions use the former plugin path. The links below point to the current one.

| Existing responsibility | Verified boundary | Proposed integration |
|---|---|---|
| [Project enrollment](../../../plugins/unicomplex-impact/project.mjs) | A Git-common marker links worktrees, a private local record tracks sessions and impact progress, and explicit bindings can skip automatic enrollment. | A separate opt-in memory binding. Verify project, authority, host, session and child. A new clone requires explicit association. |
| [Workspace persistence](../../../src/celld/worker/workspace-cell.ts) and [routing](../../../src/celld/routed-handler.ts) | A mutation can write a command receipt, multiple events and a new workspace snapshot. Membership is checked in the route for journal reads. | Import authorized coordination facts via sequence into a separate archive. Never copy every turn into snapshots or call the transport behind its authorization check. |
| [Intent and impact reducer](../../../src/celld/domain/reducer.ts) | The Hub matches reported changes to other agents’ active declarations by contract, assumption or overlapping scope. An acknowledgment can unblock completion. | Show the producer affected owners, include long-lived dependencies, start the conversation and verify the result independently. |
| [Identity resolver](../../../src/hub/identity-resolver.ts) | The trusted local interface accepts agent identity inputs. Those are insufficient to authenticate remote readers. | Bind an independent principal to each approved memory operation. Shared mode waits for a real authority. |
| [Code Mode](../../../src/code-mode/execute-tool.ts), [variables](../../../src/code-mode/vars-operations.ts), [discovery](../../../src/code-mode/search-index.ts) | Variables can hold values within a runtime. Tool discovery and explicit thought/session records cover part of the work. | Use small handles in variables. Add a scoped adapter and optional per-request suggestion list. Never put raw payloads in shared runtime state or rank the global catalog in place. |
| [Server factory](../../../src/server-factory.ts), [resources](../../../src/resources/static-registry.ts), [impact stream](../../../src/http/impact-events.ts) | Session and request lifetimes differ. Impact notifications are hints. A static resource cannot force context into a client. | Use an authenticated dynamic resource or standalone sidecar where the host can consume it. Keep refresh and impact cursors separate. |
| [Decision Wiki](../../reference/decision-wiki.md) and [impact handoff](../../reference/impact-handoff.md) | Mandatory delivery and real coordination already have owners. | No new approvals. No copy of a local wiki in a shared archive. Keep each conversation with the affected agent. |

A coordination record is a useful source. It covers only operations that reached the Hub. In this study one builder produced 78 observed tool invocations and six matched Hub journal events. The two counts describe different things. Unassigned sessions, failed launches, local observations and off-Hub activity require separate capture. A project log is a record of **observable, admitted experience with stated gaps**.

## Architecture

```mermaid
flowchart TD
    Host["Enrolled host, tool or observer"] --> Intake["Consent, attribution, redaction, durable intake"]
    Hub["Authorized Hub journal"] --> Intake
    Intake --> Private[("Private SQL log")]
    Private --> Release["Explicit publication or preapproved class"]
    Release --> Shared[("Project SQL log per audience")]
    Private --> Read["Authorized snapshot and exact references"]
    Shared --> Read
    Read --> Agent["Agent investigates and acts"]
    Read --> Views["Rebuildable search, graph and hypothesis views"]
    Agent --> Evidence["New observations and cited claims"]
    Evidence --> Intake
    Views --> Packet["Optional bounded task state"]
    Packet --> Agent
    Packet -. experimental next-step feedback .-> Suggest["Rank evidence and tool suggestions"]
    Read --> Suggest
    Suggest --> Agent
    Registry["Current authority and sealed run manifest"] --> Host
    Registry --> Read
    Registry --> Views
```

**Trace through a single turn.** A caller requests a price check. The host proposes a tool call. The executor records its dispatch and a verified result, the host observes a timeout, and a later attempt retrieves the prior receipt. A turn-level row can group these observations but cannot truthfully reduce all of them to “succeeded” or “failed.” Preserve each witness and the causal links. A new model step can obtain an exact permitted result by reference and avoid repeating a completed action. Absence of a receipt still means unknown.

The project can present one logical address space with many enrolled sessions. The first deployment can use one owner-controlled local broker. Cross-machine access requires a project service with independently authenticated readers and writers. Each exact audience has its own log and indexes. Explicit publication creates an authorized copy. The shared service owns the shared order, each source owns its local order, and causal links carry the rest. There is no assumed universal chronology.

### Invariants that govern the synthesis

1. **History has a unit smaller than a turn.** A turn groups ordered events. Tool request, permission decision, output, message, verification and context reset are distinct facts. Exact evidence, truncation, redaction, reports and guesses remain distinguishable.
2. **Immutability applies after admission.** Correct a fact with a later record. Retention and withdrawal can remove payloads and derived information. An address can become unavailable and can never name different bytes.
3. **Accessibility precedes inference.** Private records cannot affect another audience's counts, rank, status, graph topology, suggestions or gap signals. A private observation can be useful to its owner without being public evidence.
4. **Memory grants no authority.** Current permissions, local governing decisions, pins, impacts and release checks remain independent. An archive entry cannot approve an edit, run a tool, acknowledge a change or promote itself into policy.
5. **Corrections beat repetition.** Count distinct attested origins and dependencies. A claim losing support stops influencing the next eligible read. Old claims cannot reappear merely because their disproof expired.
6. **The producer initiates.** The workspace identifies affected work and supports delivery in both directions. The consumer assesses the consequence. Both parties can inspect the outcome. A post, a wake-up and a decision are distinct observations.
7. **Each layer can fail separately.** Losing search, a state view, automatic injection or a research ranker restores a known simpler path. A missing permission, uncertain deletion barrier or required contract fails closed for the dependent operation. No memory failure silently weakens the existing gate.

Before deciding to build, review the [two-agent scenarios and remaining choices](evaluation.md#review-before-a-build). Shared history, automatic memory injection, changed ranking, optional embeddings and a routed provider are separate decisions.
