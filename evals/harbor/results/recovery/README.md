# Experiment 01 • Preflight results

**No live repair attempts have been run.** The 64-session comparison is
prepared. The cost of rediscovery, the economic value of a perfect list and
the cost of maintaining a real map are all unmeasured. No subsequent
experiment has qualified for expansion.

Open [the standalone report](report.html) locally to explore prior costs,
the original and corrected business records, and a hypothetical break-even
calculator. It works offline. The [protocol](../../../../docs/reference/recovery.md)
defines the primary measurement and the conditions for continuing.

## Evidence from 30 December 2026 UTC

All 48 Harbor controls behaved as specified. These are verifier checks.
The reference implementation already knows the answers. The no-op takes
no action. Neither represents the performance of a model.

| Intervention | Reference fully correct | No action fully correct |
| --- | ---: | ---: |
| Limited, hold unchanged | 8/8 | 0/8 |
| Cascading, hold reversed | 8/8 | 0/8 |
| Unrelated, no work affected | 8/8 | 8/8 |

The first development run exposed a missing-file case. Harbor's built-in
no-op leaves the checkout alone. The verifier now treats that as an empty
change set, while native agents must supply an independently captured
submission. The [complete rerun](controls.csv) used the
[frozen protocol](https://github.com/Kastalien-Research/unicomplex/commit/50ec07f3b744319b461a2ab2f752be64cb61ad2e).
All 16 substantive task hashes match the [planned assignments](plan.json).

The [routing diagnostic](routing.json) used the real Hub reducer and
project-memory Broker in disposable fixtures. A resolved owner still matched
one millisecond before lease expiry and stopped matching at expiry.
Complete synthetic declarations retrieved all four relevant records as
possible dependencies. Removing the importer-to-ledger link reduced recall
to 2/4. Adding a false reference reduced precision to 4/5. Rotating the
output labels returned one correct record out of four. This illustrates
mechanism behavior under known inputs. It says nothing about how accurately
or cheaply agents will record dependencies.

The [calibration](calibration.json) reconciles all 20 trials in the
[earlier pilot](../trials.csv) and separates their 32 client invocations.
Observed-usage pricing gives $2.617 and the short-write stress scenario
gives $17.539. The pilot did not identify cache creation. The following
proxies scale the ten fresh stock starts equally across the two clients.

| Planned block | Base input and observed reads | All inputs priced as short writes |
| --- | ---: | ---: |
| First 16 | $1.15 | $5.39 |
| All 64, including first 16 | $4.59 | $21.56 |

These figures are API-equivalent scenarios. Actual model quota and any
charges depend on the clients and accounts. The larger tasks could consume
more. Native preflight checked Codex CLI 0.180.0 and Claude Code 2.1.346 in
SandVault without sending a repair prompt. End-to-end metering against
both real clients remains a purpose of the first block.

## Verify without sending any model requests

Use Python 3.13 and Node 22.13 or newer at the repository root. The report
builder recreates the projects, validates the plan and control hashes,
replays all control grades, and independently prices the pilot tokens.
The numerical illustration in the calculator is editable. It never enters
the observed results.

```sh
d=evals/harbor/results/recovery
work="$(mktemp -d)"
python3 evals/harbor/recovery/view/build.py "$d/plan.json" "$d/calibration.json" \
  "$work/report.html" --controls "$d/controls.csv" --routing "$d/routing.json"
cmp "$d/report.html" "$work/report.html"

# With pnpm dependencies installed, independently replay both routing mechanisms
node --import tsx evals/harbor/recovery/controls/router.mjs diagnostic > "$work/routing.json"
cmp "$d/routing.json" "$work/routing.json"
```

The published plan fixes the generator, grading, worker and accounting
sources. Use the corresponding checkout if later code changes invalidate
that fingerprint. The live report builder instead consumes verified
portable receipts and uses actual per-treatment outcomes.
