# Experiment 01 • The value of knowing where to look

How much can we afford to spend on a dependency map? Give a fresh agent a
verified correction. Compare the cost of restoring a whole project with
ordinary search and with the exact locations that need review. Each trial
starts from an existing, previously correct body of work.

This is a feasibility experiment. Four projects cannot establish a population
effect. A list of locations measures one possible use of a perfect map. The
experiment assigns no cost to procuring the list. It produces a target price
for the next experiment.

See the [evidence and interactive report](../../evals/harbor/results/recovery/README.md).

## Runbook

Start from the repository root. Use the [Harbor prerequisites](harbor.md#run-the-controls)
and the pinned [environment](../../evals/harbor/requirements.txt). The first
three checks do not send any model prompts.

```sh
pnpm install --frozen-lockfile
pnpm test:harbor
work="$(mktemp -d "$HOME/uc-recovery.XXXXXXXX")"
uv venv --python 3.13 "$work/env"
py="$work/env/bin/python"
uv pip install --python "$py" -r evals/harbor/requirements.txt
"$py" evals/harbor/run.py recovery prepare --out "$work/frozen"
"$py" evals/harbor/run.py recovery smoke --out "$work/controls"
node evals/harbor/recovery/native.mjs preflight
```

The offline tests require neither Docker nor a model. Preparation generates
16 tasks and 32 ordered comparisons. The smoke run executes 48 Harbor
trials, including eight additional no-impact tasks. Every oracle must pass.
Every no-op must fail both correction types and pass every irrelevant
publication. The preflight requires [native SandVault logins](sandvault-workers.md#prepare-the-mac).
It checks agent identity, permissions, configuration and the disposable
checkout. It opens an ephemeral Codex thread without starting a turn and
checks the Claude CLI flags. The live adapter also verifies the model
returned by each client and rejects silent substitution.

**Live, resume and continue spend real model quota.** Run on Apple Silicon macOS
with the default SandVault profile. Choose a private run directory under
the host user's home, outside this checkout. Keep the machine awake.

```sh
# First 16 sessions, eight matched pairs
"$py" evals/harbor/run.py recovery live --out "$work/study"
# After checking receipts, estimated costs, cache sensitivity and isolation
"$py" evals/harbor/run.py recovery continue --out "$work/study"
# Recheck all evidence and regenerate the data without sending prompts
"$py" evals/harbor/run.py recovery report --out "$work/study"
"$py" evals/harbor/recovery/prices.py "$work/study/receipts.json"
```

Export a portable set of receipts and synthetic JSON records into a new
directory. The second command needs only Python, Node and the checkout at
the study revision. It regenerates every fixture and prompt, recomputes
the prices, checks the CSV and runs the hidden verifier on each captured
submission. The verifier never executes code from a submission.

```sh
"$py" evals/harbor/recovery/view/archive.py "$work/portable" --export-from "$work/study"
"$py" evals/harbor/recovery/view/archive.py "$work/portable"
```

The portable evidence verifies internal consistency. Independent attestation
of a vendor request or a charge would require separate provider records.
Review exported files locally before publishing.

To reproduce the separate routing checks and render an offline report,
use the [pilot calibration](../../evals/harbor/results/recovery/calibration.json)
or its independently regenerated equivalent.

```sh
node --import tsx evals/harbor/recovery/controls/router.mjs diagnostic > "$work/router.json"
"$py" evals/harbor/recovery/view/build.py "$work/study/receipts.json" \
  evals/harbor/results/recovery/calibration.json "$work/study/report.html" --routing "$work/router.json"
```

The diagnostic runs the real Hub reducer in memory and the project-memory
Broker against disposable local databases. A constructed set of eight
declarations exercises `assign`, `reference` and `previewImpact`. A cited
property can merit review while still being labeled possible. Only an
attested load can give confirmed coverage. The sensitivity examples omit
one link, add one false reference or rotate the role labels together.
These are deterministic tests, never estimates of agent performance.

Each dispatch consumes an exclusive claim. A changed task, changed client,
invalid receipt, failed cleanup, shared session or failed isolation check
stops the run. Never clear a claim to replace a result. Inspect errors in the
private job directory. Incomplete blocks cannot advance. A model failure
such as an incorrect repair is a scored attempt. A missing meter or failed
infrastructure is an incomplete measurement. Disclose the attempt and all
known usage before a new run. Never impute zero cost. A timeout counts as
failure, and an invocation missing final accounting prevents a complete
economic comparison.

If execution stopped *between* attempts inside a block, use
`"$py" evals/harbor/run.py recovery resume --out "$work/study"`.
The runner checks for one uninterrupted sequence of claims and jobs,
reconciles all receipts and regrades every completed submission. It
rejects an unfinished attempt. It cannot cross the 16-session checkpoint.
At exactly 16 use `report` to verify the checkpoint and `continue` to start
the next block after review.

## Preregistered design

- Seeds 173, 421, 647 and 859 are independent project blocks. The first
  and third expose supplier IDs on downstream work. The others require
  joining through the source account, docket or mandate. Visibility is
  balanced across projects and remains confounded with seed in this pilot.
- At each seed, one or 30 books contain eight responsibilities each. The
  additional 29 books represent other companies with similar identifiers,
  including superseded records. The same four addresses need review at
  both depths. Hold exposure changes in both conditions. Only the cascading
  correction reverses the hold. The credit committee relies on positive
  purchases and the status of a guarantee, independently of settlement.
  Its authorized minutes constrain written justifications so they can be
  checked mechanically. This measures a constrained decision, not the
  quality of open-ended financial judgment.
- Two independent counterfactuals correct different suppliers in the same
  checkpoint. A third publication affects an unused property and is an
  offline control. Reserve a change to temporal eligibility rules for
  confirmation on fresh projects. No live production occurs in this stage.
- Cross four seeds, two histories, two corrections, two clients and two
  treatments. Seed 23261 determines order. Each client by history by
  correction stratum has both orders twice. Both arms go first four times
  per project. The first 16 sessions include each stratum and all four
  projects. Run serially, one Harbor job per attempt. No hidden feedback,
  automatic retries, discretionary rescue or stopping based on early wins.
- Use one fresh stock native client with medium effort, identical tools,
  one 300-second wall budget for the client process and the same project
  in each arm. The agent sees the correction and the entire public project.
  The perfect treatment appends an alphabetically sorted list of four
  opaque paths. No role labels, values, edit sequence, transitive edges or
  recommendations are supplied. The list's token cost is included.
- The only evidence of success is the first completed work on disk. Public
  checks validate format and identifiers. The private JavaScript verifier
  re-derives correct behavior independently of the Python generator,
  including signed hidden importer transactions, net balances, hold and
  cited amount, credit disposition, supporting volume and minute.
  It checks unaffected rows throughout history and the adapter checks the
  full checkout for extra files, changed inputs, missing files, links and
  commits. Any failed component gives zero reward. A reviewed but
  unchanged decision with stale grounds fails. The verifier cannot observe
  a correct agent's private reasoning.

## Isolation and audit trail

The host hashes each task before dispatch, validates the original and
reference solution and tries each incomplete repair. It gives the guest a
single synthetic Git commit, without a remote, hidden cases, answers, work
history from another trial or any Unicomplex credentials. Codex uses
ephemeral threads with memories and web search off. Claude uses a fresh
session ID, disabled automatic memory and no session persistence. Verify
the dedicated guest identity, denial of the host home, matching checkout,
absence of session history and disposal of the unique guest directory.
The shared SandVault account supports cooperative agents. This check
does not attest to isolation against a malicious client or vendor-side
prefix reuse. Do not delete unrelated histories. No forks are needed here.

Harbor gives Docker a copy of the original fixture and the captured JSON
for grading, with networking disabled. The host replays the same checks
on the sealed input and data. It compares the graded snapshot, Harbor
metadata, token totals, prompt digest, client, task and base identities.
Keep native logs, raw client identifiers and private run paths local. The
portable receipts contain token counts, session digests, changed addresses,
scores and hashes. They contain no chat or raw tool messages.

## Calibration and rates

The [pilot](../../evals/harbor/results/README.md) supplied 20 trials.
Reconcile its private receipts against the public CSV when available.

```sh
"$py" evals/harbor/run.py recovery calibrate --pilot "$pilot" --out "$work/calibration"
```

Difference cumulative Codex thread totals. Treat each pilot Claude process
as one invocation. Aggregated pilot receipts cannot identify cache creation
or long requests. Standard base input rates give $2.617 for 32 invocations.
91.8% of inputs were reads. Charging every input as a short write gives
$17.539. The 64-session proxy from all ten fresh stock starts is $4.59 or
$21.56 respectively. These are historical scenarios, neither a cap nor a
prediction of actual charges. Thirteen of 16 quiet managed events were inbox
operations. Their marginal token cost remains unmeasured.

Freeze USD per million tokens at standard rates checked on 30 December 2026 UTC.

| Model | Input | Read | Short write | Extended write | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | 8 | 0.40 | 10 | 20 | 40 |
| Same, above 272,000 input tokens in one request | 16 | 0.80 | 20 | 40 | 60 |
| [Claude Opus 5.5](https://platform.claude.com/docs/en/about-claude/pricing) | 4 | 0.20 | 5 | 8 | 20 |

Observed usage prices identifiable cache creations at their reported
duration. Price undifferentiated Codex non-read tokens as base inputs.
Deduplicate Claude message IDs, keep the last streamed counters and compare
them to the process total and [client-side estimate](https://code.claude.com/docs/en/agent-sdk/cost-tracking).
The first Claude session (attempt 5) exposed a difference of 2,118
output tokens between the streamed events and the final receipt. The
[metering amendment](../../evals/harbor/recovery/controls/metering.json)
keeps this difference at session level as `unallocated_output`. The final
receipt includes these tokens. Every view charges them exactly once at
the same output rate. Accept a positive difference only when all input
and cache counters match and reference pricing reproduces the CLI
estimate. Reject excess streamed output or any Codex discrepancy.
The amendment pins both versions of the harness and the original plans.
Prompts, jobs, order, grader and economic rules stayed fixed. No attempt
was discarded or repeated.

The cold-start scenario charges first-request reads as short writes.
Subsequent reads retain their discounts. Some later prefixes may also
predate recovery. Stress that uncertainty by pricing all inputs as short
writes, retaining known extended writes. These scenarios are estimates,
not invoices. Report individual and total spend in every view.

## Decision rule

For each history, pool the clients with equal weight and show both
separately. Let c be mean spend across attempts and r be complete restores
divided by attempts. Cost per restore K = c/r is undefined at zero successes.
Report the largest extra spend per guided attempt that ties unaided cost
per restore as B = r_g K_u − c_g when K_u exists. A negative B means
even free guidance misses the cost target. Preserve reliability differences,
including apparent wins with a loss of accuracy.

The interactive report also shows the implied spending limit for each
of eight ordinary assignments. Let `a` be common ordinary spend per cycle,
`f` a one-time backfill expense divided by the horizon, and `p` the chance
of a correction. Set `s_i = 1 − p + p r_i` for each arm. If both arms can
succeed, the capture cost per assignment that yields equal cost per
successful cycle is

```text
[s_g (a + p c_u) / s_u − a − p c_g − f] / 8
```

With perfect observed success and no backfill, this becomes
`p (c_u − c_g) / 8`. The calculator treats the desired correction
reliability as a separate constraint. The project omission table is a
descriptive check added during execution. Neither changes the advancement rule.

The 16-session checkpoint is for instrumentation and pricing only. After
64 sessions advance if at either history guided repair improves reliability
or reduces K. Flag cost–reliability disagreements. Treat an opportunity
depending on unresolved cache assumptions as unresolved. Stop expansion
if there is no benefit. Show failures as failures throughout.

For a descriptive reliability interval the report first averages the
binary scores within each project. For n independent projects the pointwise
95% [Hoeffding interval](https://www.stat.cmu.edu/~larry/%3Dstat700/Lecture6.pdf)
extends √(log(40)/(2n)) on either side of their
mean, clipped to [0, 1]. With four projects even a perfect observed rate
has a lower bound of only 32.1%. No extra confidence is earned by testing
both clients or several counterfactuals on the same underlying project.
The three-look replication design below requires its own adjusted intervals.

## Conditional follow-up

Measure the cost of real declarations only after an opportunity. Freeze
a separate usage estimate first. Blind agents backfill old work before
seeing an audit. Compare ongoing ordinary assignments with and without
capture. Reuse each verified checkpoint and the same declarations for
plain-file search and registry retrieval. Validate identifiers without
fixing omissions. Compare confirmed and possible matches against hidden
dependencies and test shuffles, deletions and false links offline.

Only after pricing that representation compare central, broadcast and
routed repair. Start with eight owners. Expand to 24 only with evidence.
Charge directory setup, fixed runtime costs, every invocation and an
active-only orphan audit. Vary retirement separately from dependency and
lease expiry. Use synchronized whole-project rounds and re-notify stale
readers under a common 900 aggregate client-second limit. Measure immediate
results before separate neutral probes on a resumed and a fresh agent.
Test clean, independent session forks before resuming production histories.

Keep quiet and correction costs and success rates separate. At correction
probability p mix both by (1 − p, p) before dividing spend by reliability.
Charge backfill over 1, 10, 30 or 100 cycles. An eight-assignment cycle
means 12.5p corrections per 100 assignments. Require lower cost without
lower reliability to claim economic preference. Select the primary
comparison before replication. Register independent paired evaluations
at 12, 24 and 48 projects with adjusted intervals. Invert differences to
locate crossings, including reversed or disconnected sets. Stop for
dominance, a crossing localized within ±0.05 or the fixed cap.
