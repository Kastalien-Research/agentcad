# Replication · A prior interpretation helped when the route stayed fixed

[Model studies](README.md) · [Advance plan](replication-plan.md) · [Independent audit](blind/README.md) · [Recorded choices](replication-observations.jsonl) · [Complete statistics](replication-results.json) · [Replay](reproduce.md)

**On 120 fresh synthetic projects with unchanged routing, using an earlier model decision to select one of two examples raised correct actions from 82 of 240 (34.2%) to 103 of 240 (42.9%).** The paired improvement was **8.75 percentage points**. Both conditions already showed the same previous decision to the worker. The only treatment difference was whether that decision could change the second retrieved example.

This result holds for the equally weighted combination of the two tested API snapshots and the specified fixture. The comparison followed an exploratory study that missed its multiple-testing threshold. We selected one promising contrast, locked a fresh sample and evaluated it once. The replication used its own decisions, with no pooling of prior observations. The estimand includes failed leads and cases with no change in display. A real project with less ambiguity, more reliable generic retrieval, or cheaper verification could see a different effect.

## What a success means

A previous model request resolves the first enabled site in an ordered table. A subsequent fresh worker receives the earlier choice and a current routing table. The worker selects the adapter used by the now-active site from four independent labels. It is forced to select even if the example is missing. The offline grader executes the operation on six hidden inputs. One scored action must pass all six checks. A blind guess averages 25%. Given the right example, a deterministic matcher in the preflight identified the unique operation on all 240 projects. Thus choosing an operation correctly, supplying the correct example and having access to the entire archive are distinct measures.

- **H** shows only the handoff, route and catalog. **R** adds the two generic examples. **G** may replace the second example using the previous model-selected site. **K** uses the deterministic current key for the same position. The full inventory and current routing rule are fixed.
- Within each family and block, one stable and one changed route have an ordinary retrieval hit. In both, only the second card can contain the required example. The other two routes miss. This is a deliberate stress test of a replaceable slot. The old site is absent on changed routes. A site change does not guarantee a different operation.
- The **only primary comparison** was G versus R on stable routes, averaged equally across 12 purposefully chosen task families and the two snapshots. All rebound, provider, per-block, hit/miss and other policy differences below are descriptive. No interaction or per-model test is claimed.

## Primary analysis

Across the 240 model–project pairs, G won 35, lost 14 and tied 191. Nine family differences were positive, two negative and one zero. Both endpoint point estimates were positive. The pooled difference remained between **+6.36 and +10.45 points** when any one family was omitted. The descriptive 95% t interval across the 12 family means was **+0.95 to +16.55 points**. The interval summarizes variation among these chosen families and has no population interpretation here.

The locked two-sided whole-family randomization test counted **144 of 4,096** assignments at least as extreme as observed, **p = 0.03515625**. This crosses the single prespecified 0.05 threshold. For each family the assignment exchange keeps both model observations together and swaps all stable G/R slots as a unit. Under the sharp null and no cross-call interference, independent random permutations allow these swaps conditional on the other positions. This is a test of no assignment effect on any of these decisions. It is not a test of an arbitrary population's mean.

We checked all 2,400 before-send records against their completions and regenerated every request body and its hash, including the earlier model lead, SQL examples and randomized order. All had HTTP 200, the requested model tag, a recognized terminal event, reported usage and one accepted tool choice. There were no exclusions or replacements. The independent [blind scorer](blind/audit.py) and the prespecified enumeration agreed. The grader additionally checked every pass against the randomized operation key. The client made fresh requests with no shared conversation handle. No cached input tokens were reported. Provider scheduling, hidden backend state and the absence of any cross-call influence cannot be verified from these records.

## Scores

| Subset | Pairs | H | R | G | K | G minus R, pp | Current sample in G |
|---|---:|---:|---:|---:|---:|---:|---:|
| Stable routes | 240 | 56 | 82 | 103 | 111 | +8.75 | 238 |
| Changed routes | 240 | 63 | 85 | 72 | 112 | −5.42 | 0 |
| All projects | 480 | 119 | 167 | 175 | 223 | +1.67 | 238 |
| Stable, generic hit | 120 | 26 | 48 | 50 | 57 | +1.67 | 119 |
| Stable, generic miss | 120 | 30 | 34 | 53 | 54 | +15.83 | 119 |
| Changed, generic hit | 120 | 32 | 54 | 34 | 52 | −16.67 | 0 |
| Changed, generic miss | 120 | 31 | 31 | 38 | 60 | +5.83 | 0 |

| Subset | Pairs | H | R | G | K | G minus R, pp | Current sample in G |
|---|---:|---:|---:|---:|---:|---:|---:|
| GPT-5.4 nano · stable routes | 120 | 30 | 28 | 33 | 38 | +4.17 | 118 |
| GPT-5.4 nano · changed routes | 120 | 35 | 32 | 31 | 40 | −0.83 | 0 |
| GPT-5.4 nano · all projects | 240 | 65 | 60 | 64 | 78 | +1.67 | 118 |
| Claude Haiku 4.5 · stable routes | 120 | 26 | 54 | 70 | 73 | +13.33 | 120 |
| Claude Haiku 4.5 · changed routes | 120 | 28 | 53 | 41 | 72 | −10.00 | 0 |
| Claude Haiku 4.5 · all projects | 240 | 54 | 107 | 111 | 145 | +1.67 | 120 |

### Interpretation

- **Evidence placement mattered.** R exposed the correct example on 120 of 240 stable pairs. G exposed it on 238. When ordinary search missed, the scores were 34 and 53. On hits, they were 48 and 50. A model can still fail with the right example in view. G selected the correct operation on only 103 stable decisions overall.
- **The gain was uneven.** Haiku contributed 16 of the 21 net additional correct choices. Nano contributed five. On stable cases where the actual displayed examples changed, Haiku went from 18/60 to 37/60 and nano from 15/60 to 16/60. On the other 120 stable pairs, the two conditions rendered identical requests, yet 30 choices differed. Their success counts were 49 and 50. The changed-display breakdown is a diagnostic. Do not substitute it for the full primary result.
- **The previous fact can be accurate and still displace the right record.** The lead selected the old site correctly in 476/480 attempts. In the intentionally unguarded changed-route condition G exposed the current site in **zero of 240** selections. In particular, it displaced all 120 correct generic hits. G scored 72/240 against R's 85/240, a descriptive −5.42 points. Sampling variation, uninformed guesses and occasionally identical operations prevent equating an evidence miss with an action failure. We have no positive safety finding on changes.
- **Prefer the current binding when it exists.** On stable inputs G and K produced the same displays in 238/240 cases. Sixty of those yielded different choices despite identical requests. On changed inputs K retained the correct sample in 240/240 cases and scored 112/240. Across the balanced mixture the scores were K 223, G 175, R 167 and H 119 of 480. Recombining G on stable routes with R on changed routes gives 188/480. That last value is an offline policy calculation. There is no evidence here of an advantage over direct resolution. The project has a strong reason to avoid a speculative lookup when the authoritative key is already known.

## Primary comparison by block and family

Each block below contains 24 stable projects × 2 snapshots. The five blocks were fixed parts of one trial. The family counts retain all ten stable projects per family and both model snapshots.

| Subset | Pairs | H | R | G | K | G minus R, pp | Current sample in G |
|---|---:|---:|---:|---:|---:|---:|---:|
| Block 1 | 48 | 6 | 21 | 22 | 22 | +2.08 | 48 |
| Block 2 | 48 | 3 | 14 | 18 | 17 | +8.33 | 46 |
| Block 3 | 48 | 14 | 16 | 19 | 25 | +6.25 | 48 |
| Block 4 | 48 | 15 | 17 | 21 | 23 | +8.33 | 48 |
| Block 5 | 48 | 18 | 14 | 23 | 24 | +18.75 | 48 |

| Family | R / 20 | G / 20 | Net correct choices |
|---|---:|---:|---:|
| bounds | 3 | 4 | +1 |
| dates | 7 | 14 | +7 |
| duplicates | 6 | 4 | −2 |
| duration | 7 | 8 | +1 |
| groups | 7 | 10 | +3 |
| intervals | 6 | 7 | +1 |
| labels | 6 | 11 | +5 |
| nulls | 7 | 9 | +2 |
| ordering | 6 | 6 | +0 |
| paths | 11 | 10 | −1 |
| rolling | 9 | 11 | +2 |
| rows | 7 | 9 | +2 |

## Limits and engineering consequence

The selected effect declined from +18.75 points in exploration to +8.75 in the new sample. Those estimates are not independent confirmations across different domains. The 240 new projects reuse operation families, prompt forms and finite input domains. New seeds, project records, randomized menus, routes and provider calls make this a new draw within the same task design. A separate check found 288 distinct full project records across the 48 exploratory and 240 replication projects. Numerical values can repeat.

The primary comparison held the prompt template, tool schema, previous lead, menu, current assignment and number of evidence slots fixed. Sample lengths can vary. Across both route types, nano used 79,176 input tokens in R and 79,192 in G. Haiku used 216,188 and 216,220. Generated totals were equal within each endpoint. The setup call was shared, so this comparison cannot estimate the incremental cost of deriving a lead in production. Dispatch, capture, redaction and storage overhead still matter.

In a real project, check the current edition first. Where an authoritative resolver is unavailable, evaluate recirculation on unresolved references against direct lookup, a model rewriting its own query, and a user-approved recheck. Require evidence of incremental benefit on held-out work, plus a measured reversal path. See [the proposed acceptance plan](../../evaluation.md). The experiment changes what information reaches a fixed model. It does not establish an improvement to model weights, a general reasoning gain, neural equivalence, open-ended coding success or a safe default for automatic steering.
