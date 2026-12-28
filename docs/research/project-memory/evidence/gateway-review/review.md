# What an optional inference gateway can establish

**Verdict — keep this exploratory.** The note’s core distinction survives. A gateway can witness events at its own boundary. A shared collector with complete host transport manifests matches the passive relay on all four common questions in this experiment. Favor the collector for those questions. A relay adds evidence when a client hides attempts or a stream breaks between observers. Test whether that extra evidence changes a concrete decision before introducing a new dependency.

Reviewed note SHA-256 `44e5689cbe688df28e099988ca611a955b20eaad7982e78242e4689c1c094a60`.

## One trace, five outcomes

An interrupted response contains a complete proposed action. A subsequent request with the same logical key finishes and reports four units. A peer submits the same prefix and reports two. The gateway’s serialized event record is byte-identical across these five histories.

| History | Proposal available to host | Accepted | Executed | Applied |
|---|---|---|---|---|
| Lost downstream | No | No | No | No |
| Denied locally | Yes | No | No | No |
| Accepted, interrupted | Yes | Yes | No | No |
| Execution failed | Yes | Yes | Yes | No |
| Applied | Yes | Yes | Yes | Yes |

A gateway-only answer about execution must remain unknown here. Claiming execution would be wrong in three histories. Even the applied history allows a subsequent overwrite. A workspace read establishes state at inspection time but cannot in general reconstruct whether this particular operation executed. A host execution receipt addresses the historical claim. The later terminal response does not establish success of either local action.

## Method

The offline probe groups possible histories by the exact serialized evidence available to each observer. A particular answer is identifiable only when **every** history in its group agrees. It counts exact and unknown answers across 13 questions. Counts describe this finite test universe and carry no real-world probability or product weight.

Six stage histories include the five above and a cut before the relay sees a complete proposal. Seven independent bits vary an additional hidden transport retry, logical linkage, shared prefix, a considered but omitted candidate, effective provider inclusion, billing for the focal interrupted attempt, and current workspace effect. That gives 768 worlds. A separate scenario adds an optional unrelated direct request that bypasses the relay, yielding 1,536 worlds.

The closed scenario assumes all attempts reach the relay, no transformations, no extra upstream retries, stable IDs unless explicitly removed, accurate logs and aligned request boundaries. Full collectors record every host’s transport attempts, including any direct call. Opaque application logs omit the hidden transport retry. Stage receipts explicitly report all four local outcomes, including negative ones. Selection receipts record the selector's own omission decision. Real missing receipts remain unknown. A collector retains each fact's source and trust level.

## Results

Each entry gives exact / unknown answers across 9,984 closed or 19,968 optional-bypass question instances.

| Evidence | Closed | Optional bypass |
|---|---:|---:|
| One application with receipts | 5,120 / 4,864 | 10,240 / 9,728 |
| Shared applications with receipts, opaque retries | 5,888 / 4,096 | 11,776 / 8,192 |
| Shared host transport only | 5,120 / 4,864 | 10,240 / 9,728 |
| Shared host transport plus stage and selection receipts | 7,424 / 2,560 | 14,848 / 5,120 |
| Passive relay without logical IDs | 3,584 / 6,400 | 4,096 / 15,872 |
| Passive relay with IDs | 4,352 / 5,632 | 5,632 / 14,336 |
| Relay plus stage receipts | 6,912 / 3,072 | 10,752 / 9,216 |
| Relay plus stage and selection receipts | 7,680 / 2,304 | 12,288 / 7,680 |
| Both boundaries plus both receipts | 7,680 / 2,304 | 15,360 / 4,608 |

- Complete host transport and passive relay agree in all 768 closed worlds on total attempts, operation linkage, shared prefix and reported units with a missing-report count. Opaque retries make the first and last totals unknown to the application collector. Removing logical IDs makes linkage unknown to the relay. Equal payloads need not represent retries.
- Adding relay observations to complete host receipts settles **256 additional answers**, all about a proposal reaching the relay before potential downstream loss. It adds no execution answers. This advantage is specific to the tested questions. Independent clocks, client-to-relay loss and relay-side retries would create additional distinctions.
- With optional bypass the relay cannot establish whole-fleet attempts or usage in any world. It can report routed activity and uncertain coverage. Detecting an actual bypass requires independent evidence. A direct-call fallback after an ambiguous send needs reconciliation before retrying.
- Even the combined view leaves three questions unknown in every world. These concern provider-effective inclusion, billing for the broken attempt and current workspace state. Six reported units and one missing report describe the example. A financial lower bound requires additional accounting assumptions.

## Decision test

First compare a collector with verified transport coverage and stable, scoped attempt IDs against application logs alone. Consider a passive witness only if the remaining disputed boundary changes a specific retry, diagnosis or accounting decision and the benefit justifies the latency, availability and retention costs. A selector can log consideration and omission wherever it runs. The selection-receipt arm tests that evidence only. This exercise did not evaluate active injection, cache behavior, vendor support, live agents or coding performance.

## Reproduce

Run from this folder with Python 3.10 or later. All inputs are synthetic. The probe uses the standard library and performs no network calls.

```sh
python3 probe.py | cmp results.json -
```

The JSON includes the shared trace, per-question counts and every arm’s exact and unknown totals.
