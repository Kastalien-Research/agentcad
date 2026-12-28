# Does recirculation improve model action quality?

[Design proposal](../../README.md) · [Replication result](replication-results.md) · [Replay and interactive viewer](reproduce.md)

**Yes on a specific stable-binding task.** In the independent replication, conditioning retrieval on an earlier model decision improved first-action correctness from **34.2% to 42.9%**, a paired **+8.75 percentage points**. Both conditions already showed the model the same earlier interpretation. The intervention let it influence one of two retrieved examples before the new request. The pooled primary comparison was 103 versus 82 correct actions over 240 pairs, with two-sided whole-family randomization p = 0.0352 under the stated assumptions.

The model snapshots were fixed. This measures action selection under different evidence policies on a synthetic workload. The gain was concentrated in Claude Haiku 4.5 and in projects where generic retrieval omitted the useful example. When the active site changed, unchecked feedback displaced the right evidence. A direct lookup using the current contract was the strongest observed alternative.

| Replication cohort | Generic retrieval | Prior model key | Current host key |
|---|---:|---:|---:|
| Stable binding, 120 projects × 2 models | 82/240 (34.2%) | 103/240 (42.9%) | 111/240 (46.3%) |
| Changed binding, 120 projects × 2 models | 85/240 (35.4%) | 72/240 (30.0%) | 112/240 (46.7%) |
| Imposed 50/50 mixture | 167/480 (34.8%) | 175/480 (36.5%) | 223/480 (46.5%) |

**Only the first two cells of the stable row form the primary comparison.** We chose it after the earlier routing study. That study had no positive result after adjustment. The preceding free-text experiment recorded a negative result for optional lookup. This replication has a new locked sample, a single test and a separate analysis. Do not combine the three studies into one success rate.

## What we tested

The [recirculation proposal](../../feedback.md) makes a narrower prediction than “memory helps.” Suppose an earlier model step has resolved an ambiguity. Two later workers see the **same written interpretation**. Can the host improve the next action by using that interpretation *before* the model sees the evidence list? A plain retrieval baseline, a current authoritative lookup and a route change make that question testable.

| Experiment | What varied | Unit of success | Where to check |
|---|---|---|---|
| 1. Optional commands | Model-written handoff, one voluntary read, earlier lead, example replacement and tool ordering, or all examples | Correct operation on six hidden inputs **and** receipt ID | [Result and failures](commands.md) · [Plan](plan.md) |
| 2. Automatic evidence | Two generic examples versus selecting the second using an earlier model key or current host key | One forced function choice passes all six hidden inputs | [Study result](routing-results.md) · [Plan](routing-plan.md) |
| 3. Independent replication | Five fresh blocks of the same routing design after selecting one comparison | Identical action criterion, one primary comparison on stable routes | [Full result](replication-results.md) · [Plan](replication-plan.md) · [Blind check](blind/README.md) |

The models were `gpt-5.4-nano-2026-03-17` and `claude-haiku-4-5-20251001`. No model weights changed. The endpoint for each decision was the model's action in a tightly controlled setting. This exercise used new API requests and fictional projects. It did not run the proposed production system, recover live user conversations or wire a provider gateway into native clients. The separate [Claude Code and Codex pilot](../../evidence/README.md#real-clients-and-a-fictional-task) used actual clients with a small correlated task. The [compaction fixture](../../gateway.md#what-crossed-a-real-compaction-boundary) used native clients and a scripted summary.

### An example of the task

An earlier agent selects site S14 from a route. The next agent sees that selection and the current table, which may have switched to S36. A record might show an ISO date becoming day/month/year. Another site could instead use month/day/year. Every operation is a real, pure transformation from a fixed [library](grader/oracle.py). The four labels are randomized. The harness executes the selected function on six additional inputs and checks the outputs. There is one scored decision. The six checks are deliberately discriminating and carry no extra statistical weight.

The 12 families cover dates, duration, inclusive and exclusive intervals, missing values, sorting, row reduction, grouping, rolling calculations, paths, label formatting, bounds and duplicates. A deterministic matcher can test all four definitions against a current sample and always identify the correct one here. That is a useful control and an important limitation. In a real application, implement such a check where possible.

The second and third studies ask the model to choose even without enough evidence. An uninformed guess has a one-in-four success probability. Both give generic retrieval a hit on half the projects, always in the replaceable second position. The effect of replacing that position depends on the true hit rate, the quality and age of the prior, the availability of a direct key, and the action loss when the model sees the wrong example. None of these rates is known for production.

### How to review this

1. Open the [replication](replication-results.md) for the one primary result. Check the two providers, identical-input cases, failures, simple baseline and changed routes before interpreting the average.
2. Inspect each earlier experiment. The command design measured the cost of an awkward interface. The second study motivated the third. We report all three separately.
3. [Replay the records or generate the interactive case viewer](reproduce.md). The viewer is offline and exposes the actual selected examples, the operation menu, the answer key and the choices. No API key is needed.
4. Check the [adoption gates](../../evaluation.md). A useful benchmark result can motivate a production experiment. Turning feedback on requires independent evidence about real compactions, access controls, stale claims, competitive baselines and total work per successful task.

## Nominal API accounting

| Experiment | Snapshot | Requests | Reported input | Reported output | Usage missing | Estimate including reservations |
|---|---|---:|---:|---:|---:|---:|
| Commands | Nano | 672 | 234,363 | 9,072 | 19 | $0.0663908 |
| Commands | Haiku | 706 | 306,039 | 24,571 | 0 | $0.4288940 |
| Routing | Nano | 240 | 69,660 | 4,320 | 0 | $0.0193320 |
| Routing | Haiku | 240 | 205,097 | 5,808 | 0 | $0.2341370 |
| Replication | Nano | 1,200 | 348,257 | 21,600 | 0 | $0.0966514 |
| Replication | Haiku | 1,200 | 1,025,420 | 29,040 | 0 | $1.1706200 |

Across the three model studies, **4,258 requests** correspond to **$2.0160252** at the stated rates and retained reservations. Including the separate short inference and embedding probes brings the nominal sum to **$2.01769018**. The replication alone accounts for **$1.2672714**.

These are nominal US dollar estimates per snapshot, separate from the client pilot and the [short API and embedding probes](../../evidence/README.md#metered-research-calls). We counted [GPT-5.4 nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano) at $0.20 input and $1.25 output per million tokens, and [Claude Haiku 4.5](https://platform.claude.com/docs/en/about-claude/pricing) at $1 input and $5 output. The first study's 19 missing usage reports retain $0.0081782 of reservations in total. Account-specific discounts, credits, taxes, separate coding-agent work, actual invoices and infrastructure are outside this arithmetic. An estimate is neither an invoice nor a live quote.

The two initial studies together used 1,858 of a maximum 1,920 attempts and $0.7487538 of a $3 nominal envelope. Before submitting the routing study, the first launch correctly stopped at the private output-directory check with zero requests. The launch used a fresh external directory. The replication had its own authorization, worked from a separately locked schedule and could make at most 2,400 more attempts under a $4 nominal ceiling. Each trial preserved incomplete responses as observed. No scoring retry replaced a model decision.
