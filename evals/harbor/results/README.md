# Harbor pilot on 30 December 2026 UTC

**Both arms succeeded in all eight decision and correction pairs.** Unicomplex
delivered the decisions and routed the corrections in every measured case.
It took more client time in each of those eight comparisons. The median
within-pair increase was 23.9 seconds.

| Family | Stock | Unicomplex | Wins / ties / losses for Unicomplex | Difference | Median client seconds, stock / managed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Decision delivery | 4/4 | 4/4 | 0 / 4 / 0 | 0 pp | 14.3 / 31.5 |
| Correction propagation | 4/4 | 4/4 | 0 / 4 / 0 | 0 pp | 29.7 / 62.2 |
| Unrelated publication (control) | 2/2 | 2/2 | 0 / 2 / 0 | 0 pp | 24.2 / 39.3 |

Each family contains one pair per task per client. See the
[trial data](trials.csv) and [run instructions](../../../docs/reference/harbor.md).
A win requires the managed arm alone to pass. A tie can occur at either score.

## What happened

- **Decisions.** Both clients could find the full ledger on disk. They
  implemented the current route, the 23-parcel limit in the rationale and
  the 375 ms rollback threshold in the reversal conditions. All four
  managed trials held the edit with complete current context and an unchanged
  file before release. Claude Code echoed the text in its tool batch. Codex
  exposed the next model request and the saved delivery state.
- **Corrections.** The producer changed a different file between turns.
  Each managed recipient woke on the shared contract, read the change,
  replied in its channel and acknowledged the impact. Both arms updated
  the invoice mapping and the webhook retry settings. No final policy
  retained the old contract. An acknowledgment earned no points.
- **Control.** Neither metrics publication triggered an impact or an
  automatic wakeup. Both clients kept the existing invoice mapping.

## Cost of the eight comparisons

| Client | Median client seconds, stock / managed | Median Harbor agent seconds, stock / managed | Total tool calls, stock / managed |
| --- | ---: | ---: | ---: |
| Codex CLI | 24.1 / 50.3 | 28.3 / 78.3 | 22 / 81 |
| Claude Code | 19.6 / 42.1 | 24.4 / 62.3 | 20 / 63 |

These figures exclude the unrelated-publication control. Client time
includes process startup and the extra checks while an edit was held.
Harbor agent time also covers setup and cleanup of a fresh Hub for each
managed trial. Tool counts use each client's own
events. Cached input is included in input tokens. No price was inferred.

## Interpretation

The stock clients reached the maximum possible score. The README pointed
to the ledger, and both arms were explicitly asked to check the current
project at final review. This pilot shows no improvement in correctness
under those conditions. It cannot establish equivalence, isolate the effect
of a single hook, or tell us how often an agent would miss an unannounced
change during ordinary work. The four substantive tasks are small synthetic
policies reused across two clients. A scripted producer fixed publication
timing. All recipients were real clients.

## Reproduction and evidence

- The [measured revision](https://github.com/Kastalien-Research/unicomplex/tree/a04e21a2e808735d4a3aec6a959da82e92b39200)
  ran Harbor 0.32.0, Python 3.13.2, Node 26.5.1 and SandVault 1.48.0 on
  Apple Silicon macOS 26.7.3. Codex CLI 0.180.0 reported `gpt-6.3-astra`
  and Claude Code 2.1.346 reported `claude-opus-5-5`.
- All five reference solutions passed and all five no-op trials failed
  in offline grading containers. Live tasks had the same fingerprints.
  All 10 planned pairs completed with distinct sessions, matching
  objectives, commits, models, client versions, budgets and publications.
  No pilot trial was retried or excluded.
- After the run we added checks for session reuse across pairs and
  inconsistent submissions or metadata. Replaying the saved pilot and
  controls produced byte-identical reports.
- Before the pilot we tested the adapters on dispatch and settlement.
  One development run failed during duplicate Docker image cleanup.
  We fixed cleanup before locking the pilot and excluded all development
  runs from these counts.
- The CSV contains one row per live trial, in run order. `draft`, `final`
  and `in_scope` are the components of `reward`. `mechanism` records the
  separate host check, including no routing in the control. Empty cells
  denote unavailable or inapplicable values. Session identifiers are hashed.
  Raw local logs and account data are excluded.
