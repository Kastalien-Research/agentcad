# Optional model gateway: what it can know

**Position:** a gateway can be authoritative about *bytes and events at one boundary*. It cannot be authoritative about meaning, model state, or effects in the world. Build it only if joining boundary facts across agents changes decisions that client logs cannot.

I assume clients are explicitly configured to use it, and that vendor behaviour (caching, server-side state, usage reporting, idempotency) is unknown until observed.

## What the gateway could own

| Knowledge | Why a single client lacks it | Limit |
|---|---|---|
| Request manifest: ordered segment hashes, sizes, tool schemas, parameters, attempt ID | A client can record its own, but not in a uniform format across different harnesses | Describes what was sent, not what was used |
| Attempt lineage | Client libraries may hide retries | Linking attempts is inference unless the client supplies an ID |
| Delivery state: sent, first byte, last byte, terminal event | The client sees only its side of the hop | Upstream completion may be unknowable |
| Fleet cost: duplicate prefixes, concurrent spend, abandoned streams | Requires a cross-agent view | Reported usage is not an invoice |
| Cross-agent exposure: which agents were sent content hash H, and when | No client sees its siblings' requests | Exposure is not knowledge or belief |

The first two rows are conveniences that good client instrumentation could match. The last two are the real case for a gateway, although a shared log collector could approximate them.

## Claims that remain impossible

- **"The model knew X."** Only "X was in the submitted request" is supportable.
- **"This is the full effective context."** Provider-side additions, truncation, or referenced state may be invisible.
- **"Replay reproduces the run."** Reconstructing a request does not reproduce its output.
- **"The tool ran."** A tool call is a proposal, and a tool result is the client's report.
- **"The file is still in this state."** The gateway sees past reads, not the workspace.
- **"The summary preserved what mattered."** It can detect that compaction changed the bytes, not whether meaning survived.
- **"The failed request cost nothing."** Without a usage record, the cost is unknown, not zero.
- **"This is all the activity."** Traffic that bypasses an optional gateway is missing, so coverage must be stated.

## Manifests with explicit uncertainty

Each field should carry an evidence class:

- **Observed:** bytes or events crossed the gateway.
- **Reported:** the client or provider asserted it.
- **Inferred:** derived by a named rule, such as retry matching.
- **Unknown:** not available, with a reason.

Aggregation must not upgrade a class. A total containing one unknown attempt is a lower bound plus an unknown count.

Reconstruction also has levels:

1. **Structural:** hashes and order only.
2. **Request-exact:** retained bytes can be reassembled.
3. **Effective-context:** what the model actually processed. This is unattainable from the gateway alone.

Hash-only storage limits retention risk but permits only level 1. Level 2 means holding source code and conversation content.

## Passive relay versus context assembler

| | Passive relay | Context assembler |
|---|---|---|
| Action | Forwards unchanged, records | Selects, reorders, or injects content |
| Authority | Witness | Participant |
| Added knowledge | What the client sent | Also what was considered and omitted |
| Potential gain | Diagnosis, accounting | Deduplication, sharing sibling findings |
| Main failure | Missing or misleading records | Wrong, stale, or conflicting context |
| Cache effect | Neutral if bytes are unchanged | May disrupt prefix reuse |
| Fallback | Bypass is semantically simple | Bypass changes agent behaviour |

The assembler knows its own selection decisions exactly, which is a real advantage. But it creates a second author of context: the client believes it sent A, while the model received B. Later compaction may then summarise responses to material the client never held. The assembler therefore needs two manifests, *client-submitted* and *gateway-forwarded*, plus a visible diff.

Assembly is also possible without a gateway: a client-invoked retrieval tool can offer sibling findings while leaving the client as sole author. That should be the default comparison.

## Worked counterexample: a retry across a broken stream

Agent A asks for a change to `parser.py`.

1. Attempt 1 streams a complete tool call, `apply_patch(P1)`. The connection drops before the terminal event and usage record.
2. The client, by hypothesis, acts on completed tool blocks and applies P1.
3. The client retries with its original history. Attempt 2 returns `apply_patch(P2)`, which also succeeds.
4. The client compacts: "Updated parser; patch applied."
5. Agent B requests context about `parser.py`.

A naive gateway marks attempt 1 failed, attempt 2 successful, counts one attempt's cost, and tells B that P2 is the change. **All three conclusions may be wrong:** the file contains P1 and P2, attempt 1 may have been billed, and compaction has erased the ambiguity.

The gateway's bytes are also compatible with a different world, in which the client discarded P1. The same trace fits both, so no better gateway inference resolves it. It needs an execution receipt from the client or a fresh workspace read.

The correct record is:

- Attempt 1: tool call observed; terminal event absent; execution unknown; cost unknown.
- Attempt 2: response observed; success reported by client.
- Workspace state: unknown.
- Message to B: "Two patches were proposed; re-read the file."

A passive relay that records this is useful. An assembler that injects "P2 is current" spreads the error.

## Minimal synthetic experiment

Use a fake provider, two scripted clients, and a toy workspace with a ground-truth ledger. No real model is needed.

**Arms**
1. Client logs only
2. Client logs with shared IDs and a collector
3. Passive relay
4. Relay plus client execution receipts
5. Assembler plus receipts

**Injected faults:** a stream cut before or after a tool block, a hidden retry, compaction, a stale sibling read, missing usage, and gateway bypass. Include paired cases with identical wire traces but different workspace outcomes.

**Questions scored against the ledger:** What was sent? How many attempts occurred? What is the cost bound? Did the tool run? Which agent saw which version?

**Measures:** correct answers, *confident wrong answers*, appropriate unknowns, and stale injections. Scripted clients test record correctness only; whether assembly improves programming needs a later trial with real models.

## Failure criteria

Reject or redesign if any of these hold:

- Arm 3 does not beat arm 2 on a question that changes a decision.
- Any paired identical trace receives a confident execution claim.
- Unknown cost is ever reported as zero.
- The relay alters payload bytes or event order.
- Bypassed traffic is not shown as a coverage gap.
- Arm 5 injects stale content without a version and a warning.
- Gateway failure prevents clients from working directly.

## The serious case against building it

The most valuable facts live elsewhere. Intent, compaction, and tool execution belong to the client; file truth belongs to the workspace; billing and effective context belong to the provider. The gateway sits between them, seeing much and settling little.

It also adds a streaming-critical failure point, tracks changing protocols, and concentrates sensitive content. Its tidy records invite overconfidence. Shared IDs, client-emitted manifests, tool receipts, and a collector may provide most of the value without sitting in the request path.

**Recommendation:** start with arm 2. Add a passive relay only if hidden retries or inconsistent client logs prove material. Defer the assembler until a client-invoked retrieval tool has demonstrably fallen short.
