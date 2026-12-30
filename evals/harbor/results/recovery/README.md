# Experiment 01 • What is a perfect list worth?

**All 64 repairs succeeded.** With eight records, the list saved $0.000244
per repair (0.20%). With 240 records it **added** $0.011047 (7.46%),
even though the list itself was free. At both sizes, both methods produced
identical, correct JSON on disk. A real map would also have to pay for its
creation and upkeep.

Open the [interactive report](report.html) locally to compare clients,
inspect a pair, reprice cache reads or vary the frequency of corrections.
The [protocol](../../../../docs/reference/recovery.md) fixes the economic
test. The evidence and [offline replay](#verify-without-model-access)
are included here.

## The test

A supplier audit corrected the units used in an existing set of books.
A fresh agent had to repair the importer, ledger, exposure hold and
credit decision, including the grounds for decisions that stayed the
same. The guided prompt supplied four exact file locations. Both agents
could search the same project, run the same public checks and spend up
to 300 seconds. The hidden grader inspected the first submission.

Each of four projects contributed two corrections at two history depths
for two clients. Each of those 32 pairs had an unaided and a guided
attempt. The extra 29 books added plausible distractions. The underlying
eight project–correction combinations still called for the same four edits.
Treat the four projects as the independent units. Even a perfect observed
success rate gives only a 32.1% lower endpoint under the protocol's
conservative 95% interval.

## Cost per complete repair

All figures are API-equivalent USD at the frozen rates. Each row includes
both corrections and all four projects. Each pooled row gives equal
weight to Codex and Claude Code. A positive budget is how much more we
could pay per guided attempt before losing the observed saving.

| Records | Client | Pairs | Unaided | Guided | Budget | Guided cheaper |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 8 | Codex | 8 | $0.157269 | $0.152768 | +$0.004502 | 6/8 |
| 8 | Claude Code | 8 | $0.089109 | $0.093123 | −$0.004013 | 1/8 |
| 8 | **Pooled** | 16 | **$0.123189** | **$0.122945** | **+$0.000244** | **7/16** |
| 240 | Codex | 8 | $0.170779 | $0.163557 | +$0.007222 | 6/8 |
| 240 | Claude Code | 8 | $0.125401 | $0.154717 | −$0.029316 | 2/8 |
| 240 | **Pooled** | 16 | **$0.148090** | **$0.159137** | **−$0.011047** | **8/16** |

Budgets use unrounded costs. Across both sizes, unaided repair averaged
$0.135640 and guided repair $0.141041. The prescribed decision is by
history depth. The overall average is descriptive.

### What drove the result

- **The client matters.** Over both histories, guidance reduced Codex
  cost by 3.57% and increased Claude Code cost by 15.54%. The direction
  for each client at each depth survived removing any one project at
  observed prices. The pooled eight-record saving reversed when we
  omitted project 173. These are sensitivity checks on a small sample.
- **One pair carried much of the larger loss.** In pair 15, Claude Code
  spent $0.106455 unaided and $0.268678 guided. Extended cache writes rose
  from 6,709 to 24,591 tokens. The third guided request alone wrote 17,594.
  This pair accounts for 91.8% of the pooled excess at 240 records. We
  retained it. Giving the other 15 pairs equal weight would still leave a
  $0.000968 excess. The counts cannot tell us why the agent read more.
- **More unrelated work raised total costs differently for each client.**
  From eight to 240 records its unaided mean rose from $0.1573 to
  $0.1708. Claude Code's rose from $0.0891 to $0.1254. These are total
  repair costs, including checks. The projects had searchable keys and
  explicit business rules. Neither client missed a hidden consequence.

## What this allows us to spend

The preregistered rule returns `opportunity` because the eight-record
mean favors guidance in all three price scenarios. The rule accepts any
positive saving. Its margin here is fragile. This experiment did not
measure how much a population of agents would spend constructing or
maintaining the list, how many dependencies they would miss, or what
distributed repair would cost.

At the observed success rates and with free backfill, a cycle of eight
ordinary assignments can afford at most the correction probability times
the saving per repair. For the small, equally weighted case, that gives
**$3.05 per million ordinary assignments** if one cycle in ten has a
correction, or **$30.54 per million** if every cycle does. Any setup or
retrieval expense uses part of that allowance. For the larger pooled case
there is no positive allowance at any nonzero correction frequency.

**Recommendation.** Measure the incremental cost of recording dependencies
during ordinary work before testing distributed repair. Start with
information the runtime can capture without a new model turn. Price
capture and test coverage separately for each client. A Codex-only
comparison at 240 records had $0.007222 per correction to work with,
equivalent to $90.28 per million assignments at one correction in ten
cycles. That client-specific number is a hypothesis for new projects.

A possible first cost check would take 32 sessions for eight assignments,
two clients and capture on or off. Scaling the four quiet first turns
from the [earlier pilot](calibration.json) gives $2.88 at observed usage
or $17.60 with all inputs charged as short writes. Those turns used the
older managed integration and different work. They supply a scale estimate
only. No additional model sessions, backfill or routing trials were run.

## Usage and verification

The 30 December 2026 UTC run used native Codex CLI 0.180.0 with GPT-6.3
Astra and Claude Code 2.1.346 with Opus 5.5, both at medium effort in
SandVault. All 64 session digests were distinct. Each pair shared the same
base commit and task hash. Each attempt changed exactly the four expected
records. There were no retries, excluded attempts, timeouts or failed
cleanup checks. The median native run took 27.4 seconds. The study took
about 50 minutes from first start to final completion including the pause.

| Usage pricing | First 16 | All 64 | Budget at 8 | Budget at 240 |
| --- | ---: | ---: | ---: | ---: |
| Observed cache counts | $2.2496 | $8.8538 | +$0.000244 | −$0.011047 |
| Cold first request | $2.4903 | $9.8320 | +$0.000244 | −$0.011365 |
| All reads and base inputs as short writes | $8.1962 | $32.5555 | +$0.000922 | −$0.027018 |

These are alternative valuations of the same usage. Actual account charges
are unknown. The run consumed 3,964,823 input tokens, including 3,268,891
cache reads (82.45%), and 88,656 output tokens. Codex accounted for $5.1550
of the observed estimate and Claude Code for $3.6988. Codex recorded no
first-request reads. Claude Code recorded 5,340 on the first session and
6,402 on each of the other 31. All known extended writes keep their rate.

**Accounting amendment.** The runner paused after attempt 5 because the
Claude stream counted 65 output tokens and the final receipt counted
2,183. The final total reproduced the client's $0.1515438 estimate.
[The amendment](https://github.com/Kastalien-Research/unicomplex/commit/c68aa28be4d0420ecdf58ce695eba6c8ac1cab82)
keeps partial streamed counts intact. It records the remaining tokens at
session level and prices them exactly once. All 32 Claude sessions showed
a residual, totaling 58,004 output tokens. Every input and cache count
reconciled and every final cost agreed with the client to nine decimal
places. The first five submissions were regraded before resuming at
attempt 6. The original plan, treatment order, prompts and grader remained
unchanged. The complete 16-session checkpoint was checked before attempt 17.

## Preflight evidence

All 48 Harbor controls behaved as specified. These are verifier checks.
The reference implementation already knows the answers. The no-op takes
no action. These scores establish what the verifier can detect.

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
gives $17.539. The pilot did not identify cache creation. The pre-run estimates below
scale the ten fresh stock starts equally across the two clients.

| Planned block | Base input and observed reads | All inputs priced as short writes |
| --- | ---: | ---: |
| First 16 | $1.15 | $5.39 |
| All 64, including first 16 | $4.59 | $21.56 |

## Verify without model access

At the study revision, use Python 3.13 and Node 22.13 or newer from the
repository root. No credentials, Docker or network access are needed for
replay. [The frozen plan](plan.json) and the [live plan](live-plan.json)
have identical assignments and task hashes. The [checkpoint](checkpoint.json)
binds the first 16 receipts to the live plan. The [trial table](trials.csv)
contains the same usage and scores in a compact form.

```sh
d=evals/harbor/results/recovery
v=evals/harbor/recovery/view
work="$(mktemp -d)"
python3 "$v/archive.py" "$d"
python3 "$v/build.py" "$d/receipts.json" "$d/calibration.json" \
  "$work/report.html" --routing "$d/routing.json"
cmp "$d/report.html" "$work/report.html"

# Recreate the separate preflight view and replay all 48 controls
python3 "$v/build.py" "$d/plan.json" "$d/calibration.json" \
  "$work/preflight.html" --controls "$d/controls.csv" --routing "$d/routing.json"

# With pnpm dependencies installed, replay both routing mechanisms
node --import tsx evals/harbor/recovery/controls/router.mjs diagnostic > "$work/routing.json"
cmp "$d/routing.json" "$work/routing.json"
```

The archive check regenerates each project and prompt, verifies the
[receipts](receipts.json), regrades the [saved final edits](submissions.json)
against the original checkout and reconstructs the CSV. It never runs
submitted code. It can establish internal consistency. The native session
identifiers, logs and billing records are outside this public evidence.
