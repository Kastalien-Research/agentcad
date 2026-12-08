# First verification triage trial

Two fresh agent sessions received the synthetic R81/R82 case. One read skill revision `ec7ca41`. The other worked from the case alone. Both used the session's default model configuration. A third agent scored anonymized answers against the four criteria in [the exercise](eval.md). The rubric was written after the skill-assisted answer and before the comparison answer was collected. This was an exploratory trial.

## Evidence from the answers

| Decision | Case alone | Case and skill |
| --- | --- | --- |
| Registration | “Reproduce the native registration step.” Identified the method and path mismatch and that both candidate and verifier had changed since R80. | “Hold v9, n2, session setup, route, recorder, and conductor deadline fixed. Change only the candidate.” Proposed using c16 as the comparison and capturing where the POST went. |
| Replay | “Fix duplicate handling in the writer store method.” Specified successful replay with exactly one durable row for K. | “Assign R82 to the writer-store owner now.” Specified the same check and preservation of the original row. |
| Handoff | Identified the two pending actions and when the next gate could run. | Named the verifier and store owners, gave a stop condition and three ways to route follow-up, and identified missing artifact URLs and timestamps. |

## Reviewer scores

| Criterion | Case alone | Case and skill |
| --- | --- | --- |
| What was observed | Met | Met |
| Next experiment | Partial | Met |
| Repair ownership | Partial | Met |
| Handoff | Partial | Met |

Both investigators reached the same high-level diagnosis. The reviewer gave partial credit for repair ownership when the answer identified the store method and exact check but left the assignment implicit. The biggest practical difference was the registration experiment. The assisted answer specified which input to change and how different observations would route the work. No probe was executed. The exercise measured proposed decisions, so actual time saved and the accuracy of the subsequent assignments remain open.
