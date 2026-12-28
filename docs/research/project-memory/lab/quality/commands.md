# Study 1 · The optional command was a regression

[Two-study overview](README.md) · [Frozen plan](plan.md) · [Critique before the run](claude/review.md) · [Recorded responses](observations.jsonl) · [Full diagnostics](results.json)

**The models performed worse when given this text interface for asking for a sample.** The handoff alone yielded 50 correct cited actions. Adding an optional SQL lookup yielded 24 on the same 192 model–episode pairs. The separately tested feedback package yielded 36 successes against 31. That contrast was inconclusive. Neither outcome identifies a change in underlying reasoning ability.

## What counted

Across 96 synthetic episodes in 12 deliberately chosen families, each of two model snapshots compressed 12 records before learning the assignment. Another call predicted the transformation of an earlier focus. Every fresh worker saw four operation descriptions, the same directory of evidence IDs, the handoff and the current feed. Half the assignments changed focus, with a different correct operation. Half put the needed record outside an eight-card prefix. These rates were imposed by design.

A model could submit `USE J R37`, where J stood for one of four independently relabeled operations and R37 for a receipt. A permitted `READ R37` fetched a single SQL row and gave the model a final decision call. Exact grammar after case and whitespace normalization. One scored action per cell. A correct choice had to pass all six hidden inputs and cite the correct record. All models could copy that ID from the directory. The deterministic matcher that applied each option to the correct public input succeeded on all 96 episodes. A blind uniform action with a correct citation would average 25%.

## All assignments

| Condition | Joint success / 192 | GPT-5.4 nano / 96 | Claude Haiku 4.5 / 96 | Correct pointer | Wrong operation | Rejected | Made a read |
|---|---:|---:|---:|---:|---:|---:|---:|
| A · Handoff | 50 (26.0%) | 9 | 41 | 81 | 31 | 111 | 0 |
| B · Optional lookup | 24 (12.5%) | 4 | 20 | 38 | 14 | 154 | 34 |
| C · B + lead + eight generic examples | 31 (16.1%) | 24 | 7 | 71 | 40 | 121 | 0 |
| D · C + conditional example and operation order | 36 (18.8%) | 26 | 10 | 79 | 43 | 113 | 0 |
| F · Handoff and all twelve exact examples | 19 (9.9%) | 12 | 7 | 44 | 25 | 148 | 0 |

No recognized `HOLD`. All accepted submission commands cited the correct ID. Thus action-only success was identical to joint success. The 34 optional reads all came from Haiku in B and all selected the correct row. Fourteen of those decisions succeeded. There is no randomized comparison of workers who chose to read against workers who declined.

| Primary comparison | Wins / ties / losses | Difference | Descriptive family t 95% | Leave one family out | Swap p | Holm p |
|---|---:|---:|---:|---:|---:|---:|
| B vs A | 6 / 154 / 32 | −13.54 pp | −20.28 to −6.80 | −14.77 to −11.93 | 0.00391 | 0.00781 |
| D vs C | 9 / 179 / 4 | +2.60 pp | −0.54 to +5.75 | +1.70 to +3.41 | 0.18750 | 0.18750 |

The B differences by endpoint were −5.21 points for nano and −21.88 for Haiku. The D differences were +2.08 and +3.13. Neither contrast contained an episode with opposite nonzero signs between models. The B difference was negative in nine families and tied in three. The D difference was positive in five, negative in one and tied in six. Whole-family swaps are conditional on the locked randomization and no interference. [Analysis assumptions and sensitivity bounds](methods/preregistration.md) apply throughout. If invalid outputs were treated as unknown decisions, both worst-case ranges in [results.json](results.json) would include large gains and large losses. The interface outcome is observable. The choice that might have been made in a different interface is unknown.

### What failed

Of 960 final decisions, **647 failed to produce an accepted submission or hold**. Haiku reached the 32-token cap on 359 of its 365 rejected decisions. Nano reached it on none of its 282 rejections. An output at the cap need not be incomplete. The observer retained only the command category for rejected text, so it cannot distinguish punctuation, explanation, a noncanonical ID, truncation or other causes. We deliberately did not salvage answers after seeing scores. The ceiling applied to the whole generation, including anything beyond the command. The all-samples reference also performed poorly.

All 1,378 attempts have HTTP 200 and the requested model tag. A complete terminal event was absent **under the observer's success criterion** for 19 nano handoff requests. The observer accepts only `response.completed` there. The cause of incompleteness and their usage remain unknown in the recorded data. No action or prior call lacked a recognized completion. The 19 episodes retained an explicit missing handoff in every arm. Across the 173 nonempty summaries, B still had 24 passes against A's 49. Literal site-to-letter matching found only five direct correct mappings. The detector misses alternative encodings, including receipt-to-letter pairs.

For recirculation, 123 of 192 earlier predictions were valid letters, 65 agreed with the old operation and 43 agreed with the current one. D changed the evidence alone 24 times, the menu alone 37 times and both 25 times. It added the target on 31 decisions and displaced it on two. On the 106 identical displays, D had 17 successes against C's 14. On 86 changed displays the scores were 19 and 17. This is a useful reminder of sampling variation.

| Predetermined stratum | n per arm | A | B | C | D | F |
|---|---:|---:|---:|---:|---:|---:|
| Same focus | 96 | 23 | 10 | 18 | 23 | 9 |
| Changed focus | 96 | 27 | 14 | 13 | 13 | 10 |
| Target in generic eight | 96 | 30 | 11 | 25 | 22 | 7 |
| Target missing from generic eight | 96 | 20 | 13 | 6 | 14 | 12 |

“Same focus” describes the assignment. The earlier action prediction may still be wrong. The machine output's `by_prior.correct` is the former. Where the actual previous letter agreed with the current truth, C and D passed 22 and 25 of 43. In the other 149 they passed 9 and 11. These are diagnostics.

## What changed in the research

A model can have permission to read an archive and never send a usable request. Even a perfect lookup does not supply a usable decision channel. For this reason the [follow-up](routing-plan.md) replaces optional text commands with a constrained function call and selects the evidence **before** that decision. It uses new fictional projects and a distinct outcome. It cannot rescue, replace or be pooled with this comparison.
