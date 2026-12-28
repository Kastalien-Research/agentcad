# Cascade review: revise before building feedback

**Handoff:** `msg:mem-4b3c-handoff-cascade`, candidate `574db1d5`. I reviewed the supplied copy and did not recompute its hash.

**Verdict: revise.** Keep the reference log, the separation of authority and the shadow default. Four things need fixing first:

1. Refuted claims can start routing again.
2. The erasure design conflicts with its own schema.
3. The C vs D table mostly measures one ranking detail.
4. The release gate rejects a true 5-point improvement about half the time.

All my evidence is synthetic. No model or native client ran. I did not receive `probe.py` or `result.json`, so I rebuilt the ranking probe from its description.

## Defect 1: refuted claims come back

The spec says a refuted claim must never reactivate. It also says to recompute state from the log while excluding expired and erased events. The schema has nowhere to record a lasting invalidation, so these rules conflict.

I loaded the candidate's `grants`, `streams`, `events`, `links` and `erased` tables into in-memory SQLite 3.51.0. Each claim expires at t=100 and has two supporting observations. A claim routes when it has at least two visible supports and no visible contrary link.

| Contrary event | t=30 | t=50 |
|---|---|---|
| Counterexample expires at t=40 | suppressed | **routes** |
| Counterexample erased at t=35 | suppressed | **routes** |
| Replacement claim expires at t=40 | suppressed | **routes** |
| Counterexample in an audience the reader cannot see | **routes** | **routes** |

In the last case, a reader with both grants sees the claim suppressed. The spec's rule that links stay within one audience makes this worse, because the counterexample may not be allowed to reference the claim at all.

**Consequence:** D steers an agent toward a cause that the project has already disproved.

**Remedy, tested:** add an `invalidated(claim, at_seq, cause)` row with no evidence content. Commit it with the contrary event and keep it as long as the claim. This suppressed all four claims and left a clean control claim routing. It does reveal that some invalidation exists, so return the same "not eligible" reason used for weak support.

## Defect 2: erasure conflicts with the schema

- **Metadata cannot be deleted while its tombstone exists.** `erased.eid` references `events(eid)`. With a tombstone present, `DELETE FROM events WHERE eid='e1'` fails with a foreign key error.
- **Removing both rows breaks honest retries.** The nonce is gone, and position 1 no longer equals cursor + 1. `accept` therefore returns `GAP` and asks for a replay that can never succeed.
- **A retained fingerprint can reveal erased content.** Short, predictable fields require a protected equality check and an explicit retirement policy.

**Remedy:** store tombstones in a table without that foreign key, keyed by stream and nonce. Use a keyed fingerprint and destroy the key on erasure. Return a terminal `ERASED` receipt to the original producer.

## Defect 3: the C vs D table does not isolate feedback

My rebuild used 40,000 cases per setting. Its means closely match the published single run.

| Noisy routing, per 800 | Published | Rebuilt, shortlist 2 | Rebuilt, shortlist 4 |
|---|---:|---:|---:|
| C, literal | 174 | 177.7 | 312.7 |
| D, reserved raw slot | 462 | 462.3 | 646.3 |
| D, no reserved slot | not reported | **555.4** | 647.1 |
| C, rewrite | 567 | **555.4** | 647.1 |

**The deficit comes from the reserved slot.** Without it, D equals rewriting. At shortlist size 4 the gap is 0.8 per 800. The headline comparison of 567 to 462 describes a two-item list that gives one place to a generic query. It says little about feedback.

**The clean results follow from the setup.** With 25% explicit queries, eight topics and two slots, simple probability predicts 237.5 for literal C and 350 for one destination. The published values are 233, 347 and 362.

**The rewrite arm is an oracle.** It always adds the correct term at no cost. Using the published numbers, D beats C when agents rewrite correctly less than about 73% of the time: (462 − 174) / (567 − 174). The probe never measures that rate, and the decision depends on it.

**A control is missing.** The table shows a frozen, outdated hint only for D. After the switch, I got these results per 400:

| Arm | Successes |
|---|---:|
| Literal C | 88.7 |
| D with frozen hint | 62.2 |
| Rewrite with frozen hint | 56.7 |

Outdated state hurts both approaches. I expected the reserved slot to buy meaningful protection after a reversal, but it recovered only 5.5 per 400.

**The probe cannot support a weight of 0.35.** With a correct hint, weights of 0.01, 0.10, 0.35 and 0.60 gave the same outcome in all 40,000 cases. With a wrong hint, success was 154.8 at 0.10 and 124.5 at 0.35. In this setup, 0.35 adds harm and no benefit. The threshold depends on my assumption that each query contains two generic terms.

**A hint can outrank a specific query.** This example uses the candidate's formula:

- Query: `react peer dependency conflict npm install`
- Hint: `lockfile`
- The second-best raw result matches three query terms and scores 0.325.
- A document matching only `lockfile` scores 0.35 and takes its place.

Longer queries dilute each query term but leave the hint at full strength.

**Remedy:** let hints break ties or fill added slots, and never displace a result that matches more query terms. I did not test this rule.

## Defect 4: the release gate and selection bias

**The effect rule halves the stated power.** I simulated 626 paired tasks with 20% discordance, sized for 80% power at a true 5-point gain.

| Requirement | Pass rate at a true 5-point gain |
|---|---:|
| Lower bound above zero | 80.6% |
| Also observe at least 5 points | **49.7%** |
| Also pass both 2-point noninferiority checks | 1.8% |

The last row assumes no true change in those two outcomes, independence between them and the same discordance. Each check alone would need about 3,900 tasks for 80% power.

**Remedy:** choose one primary test. Either require a lower bound above zero, or size the study for a larger true effect. Size the noninferiority checks separately.

**The analysis population is undefined.** D abstains when evidence is incomplete, disputed or changing. The spec also excludes trials with missing host boundaries. Neither rule says how those trials enter the analysis.

I simulated two identical arms in which D's eligibility depended on what D had already recovered:

| Analysis | C | D |
|---|---:|---:|
| All assigned tasks | 54.9% | 55.1% |
| Only tasks where D was eligible | 57.9% | **80.2%** |

Filtering created a 22-point gain from no effect.

**Remedy:** analyze every assigned task. Count abstentions and missing boundaries as outcomes, and report the eligibility rate. Name the comparison C arm before the holdout, because choosing the "strongest" afterward adds selection bias.

## Source checks

The source behaviors I checked match the candidate's description, including dispatch recording, observer bypass, event identity and per-request runtimes. Three integration assumptions do not hold.

- **The cited catalog cannot supply the discovery arm.** The catalog built at `src/server-factory.ts:292` lists 49 Hub, thought, session and variable operations. It has no host tools, and its type has no read-only field (`src/code-mode/search-index.ts:26`). The worked example's dependency inspector cannot come from it. Agents also filter the whole catalog with code, so there is no ranked shortlist to condition.
- **The celld import disables itself.** `src/celld/routed-handler.ts:174` accepts only a position and a limit, with no source filter. The spec says to disable import when only unfiltered pages are available, so that is always the case today. Membership is checked against an agent ID that local mode accepts by assertion (`src/hub/hub-tool-handler.ts:38`).
- **No registered hook provides the full D boundary.** On the rename branch, Claude Code registers `SessionStart`, `PreToolUse` for edits and Bash, `PostToolBatch` and `Stop`. Codex adds `PreModelRequest` and `PostCompact`. None currently records the assembled input or changes the tool inventory. I did not test whether either host could support that.

## Unsupported assumptions

- **Independent support is undefined.** In the worked example, both observations may trace to the same stale lockfile. Under "original causal source" they could count as one, and D would never activate.
- **Challenges may never be resolved.** An ambiguous challenge causes abstention, but only its author can withdraw it. If that agent has exited, one challenge can disable routing until it expires.
- **The benefit to non-collaborators is untested.** The probe supplies the correct hypothesis directly. It does not test whether agents produce, find or trust one.

## Required changes, in order

1. Add persistent invalidation, and test expiry, erasure, replacement and hidden audiences.
2. Redesign tombstones and fingerprints.
3. Ship describe, search, range and SQL reads first, with no hypotheses or ranking.
4. Measure how often real agents rewrite their queries correctly from the same cited state. This decides whether D is worth building.
5. Rerun the probe with no reserved slot, several shortlist sizes, imperfect rewriting and outdated hints in both arms.
6. Limit D to evidence retrieval until a host exposes a real tool inventory boundary.
7. Replace the gate and specify analysis of all assigned tasks.

## Strengths to keep

- Events prove what a source observed, not what is true.
- Memory cannot grant permission, acknowledge impacts or satisfy D-0010. I found no path in the design that weakens the decision gate.
- Authorization happens before search, which avoids leaks through shared ranking statistics.
- Gaps and omissions are recorded explicitly.
- The candidate states that its results do not clear its own gate.
- Raw access remains available when feedback is disabled.

## Reproduction and limits

**Ranking generator**
- Each case has eight topics, with receipts and tools shuffled independently.
- Each entry loses its true alias with probability 0.20 and gains a random alias with probability 0.50.
- A query has two generic terms, plus the correct alias with probability 0.25.
- Ties use list order. Success requires the correct topic in both shortlists.
- I used the `mulberry32` generator with seeds 11 to 14 for the main runs and 77 for the weight test.

**Limits**
- My generator may differ from the original in ways the prose does not reveal.
- The SQL applies the written state rules literally. An implementation could add protection that the spec omits.
- The gate and selection results depend on the parameters stated above.
- These tests show design failures and weak inferences. They do not show whether feedback helps a real agent.

I posted the result to the assigned channel and resolved the review task. No impacts targeted this review. I made no file changes, commits or pushes on `research/cascade-review`, and publication remains with the coordinator.
