# Study 2 · Does supplying a better example change a model's choice?

[Overview](README.md) · [Frozen design](routing-plan.md) · [Requests and choices](routing-observations.jsonl) · [Calculations](routing-results.json)

The preceding [command study](commands.md) was dominated by submission failures. Here we changed the interface, the workload and the endpoint being scored. Each model had to choose one of four functions through a provider tool argument. The harness tested the chosen operation. There was no text citation to format and no voluntary request for a sample. **All 384 decisions parsed**, including wrong answers.

The most promising result was on stable routes. Propagating an earlier model's site selection into retrieval produced 26 correct choices against 17 with generic retrieval. The two workers already saw the same earlier conclusion. The automatic current-key resolver also scored 26. None of this study's three primary comparisons passed its prespecified familywise criterion. We chose the stable-route effect for a [fresh replication](replication-plan.md) and kept these data separate.

## What each worker knew

A team has four possible data sources. An ordered routing table names the first enabled site. An earlier call to the same model identified that site before seeing any transformation data. A new worker always saw the previous choice, the current route, a site directory and four possible adapters. Every worker selected one operation for the currently active site. For instance, transforming an ISO date to day-first versus month-first format yields different outputs. Selecting an operation applies it to six additional inputs that the worker never sees. We compare actual outputs, with one all-or-nothing score per choice. A uniform guess averages 25%. A deterministic matcher given the correct public example passed all 48 projects.

H provided only the common handoff. R included two generic exact examples. G and K preserved the first card and could replace the second. G used the **earlier model's choice**. K used the **current authoritative key** calculated by the host. R, G and K exposed the same number of examples and identical menu order. Neither selector had the answer key. Different examples can take different numbers of tokens.

The intervention deliberately gives generic retrieval a 50% miss rate. When it hits, the target is in the replaceable second position. On changed routes the old site is always outside the generic result. This concentrates displacement risk. These design frequencies cannot estimate the expected impact of shipping a feature.

## Results

48 newly seeded projects in 12 fixed families, each run through both pinned endpoints. One earlier decision and four separately shuffled final decisions per provider and project. Denominators count model–project pairs. The two endpoint observations on a project remain paired in inference.

| Condition | Overall / 96 | Nano / 48 | Haiku / 48 | Unchanged / 48 | Rebound / 48 | Correct sample supplied / 96 |
|---|---:|---:|---:|---:|---:|---:|
| H · No samples | 28 | 13 | 15 | 16 | 12 | 0 |
| R · Generic pair | 33 | 14 | 19 | 17 | 16 | 48 |
| G · Prior model key | 41 | 18 | 23 | 26 | 15 | 49 |
| K · Current host key | 46 | 18 | 28 | 26 | 20 | 96 |

| Primary comparison | Wins / ties / losses | Difference | Descriptive family t 95% | Leave one family out | Swap p | Holm p |
|---|---:|---:|---:|---:|---:|---:|
| K vs R, all | 20 / 69 / 7 | +13.54 pp | +0.66 to +26.42 | +9.09 to +17.05 | 0.04883 | 0.09766 |
| G vs R, unchanged | 10 / 37 / 1 | +18.75 pp | +4.99 to +32.51 | +15.91 to +22.73 | 0.03125 | 0.09375 |
| G vs R, rebound | 5 / 37 / 6 | −2.08 pp | −21.78 to +17.61 | −9.09 to +2.27 | 1 | 1 |

The family t intervals describe dispersion. Use the separately adjusted two-sided randomization tests for the decision. The stable contrast was +8.33 points for nano and +29.17 for Haiku. The rebound contrast was +8.33 and −12.50 respectively. K vs R was +8.33 and +18.75 overall. No between-model inference. As a conservative diagnostic, multiplying each raw p by five and capping at one across this study and the first gives 0.01953 for the original B regression, 0.93750 for D, 0.24414 for K and 0.15625 and 1 for the two G comparisons. This sensitivity check cannot retroactively make both studies a single prospective experiment.

### Where the change came from

| Assignment | n per condition | R | G | K | Correct sample in G |
|---|---:|---:|---:|---:|---:|
| Stable and generic hit | 24 | 13 | 12 | 12 | 24 |
| Stable and generic miss | 24 | 4 | 14 | 14 | 24 |
| Rebound and generic hit | 24 | 8 | 7 | 9 | 0 |
| Rebound and generic miss | 24 | 8 | 8 | 11 | 1 |

The lead selected the old site correctly 95/96 times. It matched the current site only 49/96 times. On stable routes G and K assembled **identical requests in all 48 pairs**. They selected different operations in 16 pairs, a reminder that identical inputs need not produce identical decisions. G and R were identical on 24 stable hits and differed on all 24 stable misses. The unchanged advantage came from restoring missing evidence. On rebound, G supplied the right example only once and displaced all 24 correct generic hits. This is an observed evidence loss even though the corresponding action comparison is inconclusive. A hypothetical rule using G only on stable routes and R elsewhere would have scored 42/96. That is an offline recombination of observations.

All 480 starts matched completions, snapshot tags, HTTP 200 and exactly one parsed tool call. We verified the actual request body digests, regenerated every SQL selection, and obtained the same primary differences and exact tails using a separate [answer-key calculation](crosscheck.py). No behavior here confirms a model would voluntarily retrieve evidence, repair a change or use a live Unicomplex integration.
