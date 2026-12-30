# Managed acceptance evidence

**INCOMPLETE.** The managed integration in `codex/verified-acceptance`
includes the enforcement draft. The original scenarios below predate the
split. They have not all passed together on a single revision. The
former host signing key was accessible to same-account code. Results
with that key do not qualify the new [review profile](enforcement.md).

The verifier now reruns the product runner against a reconstructed
Git tree with an independent copy of the original request and fresh
controls. The disposable HTTP and workload drivers compare its stored
observations with the supervisor's results and check both signatures.
No new two-profile live trial has passed. All I01–I12 remain open for
this version. A small Git readback exercised a matching output, an omission
and a same-length substitution. A separate loopback run reconstructed
the staged route and observed HTTP 410 for `GET /timing`. The real runner
accepted the matching control and rejected the absent route and HTTP 409
for the expected reasons. Neither run used a model or granted approval.

The Git restart diagnostic reproduced a stale ranking on `dffdaca`.
The runner measured the correct file contents under five assignments.
Four lacked current preflight, including a previous plan, a different
source, a different base and an assignment that skipped admission.
The runner now binds the assignment at preflight and checks that binding
again at measurement and ranking. Only the current assignment ranked on
the repeat. A second process must obtain fresh preflight before a new
review. The earlier checkout and review remain available as history.
Run `node --test scripts/acceptance/generation.test.mjs` for this
diagnostic. It attempts nomination and acceptance with all four stale
records. It also changes one binding at a time after a valid nomination.
Each rejection left the acceptance table empty. The native ballot driver
restarts the supervisor after closing C. D has the same contents and no
signed completion. Only C can be measured again without reopening its
worker. Both older choices must be refused. One new nomination must lead
to one acceptance linked to C's immutable completion. That run is outstanding.

Recovery reads the signed inspection and the Hub result, checks the
retained commit in the verifier's private mirror and compares the current
source, base, scopes, evaluator and checks. Proposed check inputs can
be restored only through the source resolver. Controls run again.
Any configured application runs on the retained tree. Measurements and
ranking use a fresh plan pin and attempt. The original assignment is
consumed at most once, even across multiple supervisor restarts.
The stored receipt includes the new selection, fresh trial IDs and the
original signed approval binding.

The application must run successfully on the same tree with the same
source, arguments and guest identity. Recovery preserves both complete
readbacks in the supervisor's `rechecks` table. If output differs,
`managed_outcome` and `rank_outcome` include `applicationDifferences`
with the first differing offset, short excerpts and digests. Declared
checks still have to pass. `node --test scripts/acceptance/readback.test.mjs`
exercises a changing clock in a real local process. The signed restart
trial uses a clock in the guest display program as well.

After a Node or evaluator change, `review_worker` on a finished worker
requests a new inspection of its retained commit. The verifier reads
the original signed assignment and its manifest, reconstructs the tree,
runs the current controls and applications and requests a fresh review.
It rejects any different source, scope, base, revision or checks. A
renewal has its own signed record linked to the original. It cannot
close an assignment. The original Hub result and acceptance stay intact.
The next ballot still needs new measurements and a new nomination for
an unaccepted result. A refused fresh review blocks that commit.

The continuity driver exercises both the unchanged and changed settings
paths, including a verifier restart after the new inspection. The signed
positive is **unverified**. The available historical export was version
`uc.review/1`. `node scripts/acceptance/verify-archive.mjs /path/to/http422-readback.json`
matched its signature to its archived public key and checked the recorded
reviewer, revision, attempt and pin. The current verifier rejected it
for its old format and rejected a changed copy for its signature. The
export contains no current signed inspection. The test makes no new
approval and cannot establish current product acceptance.

With commit `c880c58` available locally, run
`node scripts/acceptance/verify-update.mjs`. It loads the earlier runner
from that exact Git archive and compares its persisted collector and
evaluator with this installation. The same runner matched on restart.
The changed collector required a new review on both the original base
and the applied child. No acceptance was created.

On `77bc276`, committing a tracked deletion and restarting produced no
current controls. Publication skipped that check for deletions. Run
`node --test scripts/acceptance/deletion.test.mjs` to check the repair.
The same Git operation now gives three fresh readbacks, one each for
deletion, truncation and replacement. A second implementation remains
held, ranking is empty and the acceptance table has no rows. This run
does not establish a signed push.

The signed path is still outstanding. The optional continuity run
`node scripts/enforcement/live-continuity.mjs /private/evidence --upgrade`
starts with the earlier supervisor and verifier in the disposable project.
After the first acceptance it switches to this installation. It must
refuse the previous evaluator, obtain a signed renewal, validate the same
receipt and send the renewal in a signed permit through the actual
pre-push hook. The separate second commit exercises a settings change
before acceptance. The earlier installation is removed with the trial.

The Git diagnostic `node --test scripts/acceptance/publication.test.mjs`
used two temporary repositories. It checked a default branch, a detached
HEAD, a dirty tree, a changed URL, tag exclusion, a matching remote and a
refused push with the installed hook. The fast-forward check preserved an
ignored file, a file inside an ignored directory and a conflicting untracked
file. An unrelated untracked draft survived a successful fast-forward.
The read-only PR lookup found both
open drafts using the installed GitHub CLI. The two-commit continuity
driver now restarts after finish, acceptance and application, checks the
local bare origin, and repeats the push request. That signed run and the
creation of a real PR by this path are still outstanding.

The managed live drivers require two existing, authenticated
[profiles](enforcement.md#isolated-installation-and-upgrade). Each driver
acquires the same single-trial lock, creates a fresh project and private
mirror, then calls the real verifier setup and supervisor. No
`UC_TRIAL_PUBLIC_DESCRIPTOR` or interactive binding is needed. Each run
uses a dedicated Compose project. The verifier
needs the exact original source as `managedSource` or `managedRequest`.
The first runner sends the proposed contrast and the identity of the
frozen manifest. No additional entry in `policy.json` is needed for this.
The verifier independently resolves the route, expected status and source
coverage from the original and trusted base. It recalibrates on a separate
database and requires an identical manifest. If an operator supplies
`managedChecks`, they are an additional constraint. No client can supply
a runner verdict. The loopback run also refused a changed status in the
proposal, a different manifest and a missing proposal.

### Ordinary requests and controls

An ordinary request starts on hold. `managed_outcome` reports the source
line, its exact text and why the runner cannot measure it. For a command
whose required effect is observable in process output and exit status, the orchestrator can use
[`propose_checks`](enforcement.md#observing-a-command) to supply examples
before dispatch. The host observes the same invocation on both examples
and on each candidate. A separate signed review compares the proposed
coverage with the original request. An empty result, a successful process
alone or an approval without the required observations cannot qualify work.

On `5b9ff03` the built-in runner held the missing-config request and the
proposal schema refused a program observation. The verifier also rejected
managed inspections during schema validation, including inspections with
no proposed checks. The wire diagnostic exercises strict input parsing
across the two schema versions. The program diagnostic uses a disposable
Git repository, a reconstructed tree and fixed local Node examples. It
checks the crashing baseline, the two clean outputs, plan identity,
retained mandatory clauses and an unavailable verifier. It also checks
an appended flag, fixed invalid JSON, exit 2 with a specific diagnostic,
a process crash, a signal and a timeout. Run
`node --test --test-concurrency=1 scripts/acceptance/{program,measurement-plan}.test.mjs`.
These diagnostics do not exercise signed reviews or live vaults.

The separate direct-use command is
`node scripts/acceptance/live-program.mjs /private/evidence`. It requires
two authenticated vaults and an isolated Hub. It exercises a greeting,
a failed command proposal repaired through the actual HTTP table, and
a report with a generated config value through the ordinary supervisor
tools. It checks worker access to the private plan, bad controls, distinct
signed plan and output reviews, independent measurements, a restart,
the saved acceptance and a local fast-forward. After applying the result
it restarts again and checks the fresh controls, the single unchanged
acceptance and a push to the disposable bare repository. It also inspects
the startup record before the first measurement and repeats the request
after an unrelated later commit. A fresh proposal must run its own
controls and an ineffective contrast must still hold implementation.
It makes no GitHub push. This live run remains outstanding.

On `05448cc` an empty near-miss patch used the fixed program after the
fast-forward. The two command outputs had been different at the parent
but became identical on the child. The Git and Node diagnostic in
`program.test.mjs` reconstructs the original pair for both an ordinary
command and a command combined with a deletion. It refuses a different
parent, a later edit, changed controls, scope, source or manifest ID.
It does not create an acceptance or grant publication.

At `099c8c0` the runner let a command proposal displace an established
HTTP observation after restart. Run
`node --test scripts/acceptance/observation-lock.test.mjs` for the
isolated Git and HTTP check. A local route returned 503 while a command
printed 200. A restart preserves the HTTP observation before dispatch,
after a recorded writer start and after a failed measurement. The refused
replacement leaves the current pin intact. Moving to a sibling or to a
descendant of the unaccepted result leaves unfinished checks in force.
A separate amendment to the private request produces new response
controls. No acceptance was recorded. The diagnostic calls the runner
directly. Native hook delivery, refusal of an easier command after
measurement and reuse after verified acceptance still need the signed
program trial.

## Package and build evidence

A Git export at `8d8817c` could not resolve `zod`. The same export could
not start a generated entry point. On `ce041ec` the frozen pnpm installer
and a fresh export reached the supervisor usage output. A separate npm
project built three versions of a TypeScript command and loaded the real
`zod` package. The host checks rejected a changed lock, altered package
bytes, writable files and an external link. Reinstallation after removing
the disposable cache produced the same digest. These observations were
made on the host. They do not establish SandVault or review behavior.

The direct-use runs remain **UNVERIFIED**. Run the boundary trial
`node scripts/enforcement/live-packages.mjs` and then, separately,
`node scripts/acceptance/live-program.mjs /private/evidence --packages`.
The latter requires the real supervisor to hold bad package and build
examples, secure independent plan review and admit a native worker. It
compares the package environment, compiled source and actual process
outputs across the supervisor and verifier. It also requires a new review
after restart, recorded acceptance and local application without host
build artifacts or lockfile changes.

## Subsequent observations

- At `a0d1211`, the supervisor rejected unsigned, foreign and fabricated
  results. Withdrawing a real measurement removed the only eligible choice.
  A fresh opposite-family review and Hub readback preceded two competing
  writes. Exactly one local acceptance was saved.
- A separate four-guest ballot observed a failing clause, a missing
  measurement, two selectable revisions, and a stale revision on resume.
  All 24 advisory orders left membership unchanged. One assignment closed
  and the acceptance store stayed empty. The checkout changed during this
  run. It cannot certify the final tree.
- The 26 diagnostic cases passed, including post-exit archive recovery and
  a trace read during each pause. Both gate mutations failed their target
  assertions. These exercises alone do not demonstrate a signed-in
  end-to-end archive workflow.
- The repeat on `ba5a123` was stopped for host load after the read-only
  guest. There is no result for the interrupted or queued runs.

## Reproduce the diagnostics

Run from the repository root with `KIT` set to the extracted, unchanged
`unicomplex-acceptance-v1` directory. The HTTP checks need local loopback.

```sh
git rev-parse HEAD
git status --short
python3 -B "$KIT/check.py" --seed 3112232997 adapter -- node "$PWD/scripts/acceptance/adapter.mjs"
pnpm test:acceptance
node scripts/acceptance/mutations.mjs
```

The adapter matched 108 fixed and 754 generated decisions with zero mismatches.
It ran zero integration scenarios.
Disabling either dispatch gating or eligibility filtering in a disposable
copy failed its corresponding assertion.

The [manager diagnostics](../../scripts/acceptance/managed.test.mjs) and
[observation diagnostics](../../scripts/acceptance/observations.test.mjs)
exercise real Git review, policy reduction and SQLite readback. Their
[fixture](../../scripts/acceptance/fixture.mjs) replaces the guest, Hub,
authority and ranker. Some checks also supply their own source inventory,
collector or evaluator. The archive tests run child commands and inspect
project memory through another reader. A diagnostic cannot issue a native
review or prove the live product accepted a result.

## Product evidence by scenario

Each row refers to the test with that ID under `pnpm test:acceptance`. The
last column names the additional observation needed for the full scenario.

| ID | Product | Entry point and diagnostic observation | Remaining direct evidence |
|---|---|---|---|
| I01 | UNVERIFIED | Manager launch retained the supplied full inventory after a narrower worker summary. Both attempted replacements failed. | Derive the inventory from the original archive request through the native supervisor. |
| I02 | UNVERIFIED | The project reader returned two rows for both a parent alone and a hidden child. A visible-row checker dispatched zero workers. The exact checker found the child missing and enabled one simulated dispatch. | Bind the actual launcher inventory and confirm authorized native dispatch. |
| I03 | UNVERIFIED | The same runner read a local receiver before release. Live, late and unavailable reads produced ELIGIBLE, FAILED and UNVERIFIED despite matching final history. | Bind a managed candidate to the paused receiver and independent command log. |
| I04 | UNVERIFIED | Seven defective evaluators held implementation, including one that checked only length. Both valid control orders worked. Forged receipts failed. | Check the live tool boundary and inspect control records before native launch. |
| I05 | UNVERIFIED | Launch, one-shot, resume and automatic wake held on missing or changed authority. Read-only analysis and impact discussion remained available. | Exercise native read-only, wake, resume and source change with a second independent task. |
| I06 | UNVERIFIED | In two orders, A failed, B and stale D were unverified, and only C reached the ranker. | Inspect the actual ballot under reviewer, closure and ordering changes. |
| I07 | UNVERIFIED | Empty, incomplete and complementary evidence yielded zero ranker calls and no acceptance. Prose did not permit closure. | Withdraw a current observation and check the live empty ballot and saved effects. |
| I08 | UNVERIFIED | Each eligible choice was selectable. Invalid choices failed and revoked authority prevented a write. | Confirm a real authorized choice reaches the store and invalid replies cannot. |
| I09 | UNVERIFIED | Changed bindings, conflicting results, a pending impact and unsigned races left zero receipts. | Race two authorized writes, restart and verify exactly one receipt with the same actor, attempt and evidence. |
| I10 | UNVERIFIED | Neither an approval message nor a qualifying measurement allowed unsigned completion. Both gate mutations were caught. | Compare live Hub closure with local acceptance, inspect publication holds, and repeat against a failed candidate. |
| I11 | UNVERIFIED | The reader rejected same-count substitutions, changed payload, identity, order and manual insertion. An absent population held preflight. | Exercise automatic recovery from a native worker after exit without handoff. |
| I12 | UNVERIFIED | A previous deployment observed a POST change from 200 to 422 and held an extra unmeasurable clause. The host signing arrangement has changed. | Use a fresh held-out task with both profiles. Compare the control records, direct HTTP results, signed review and saved acceptance on the target revision. |

## Direct use

These commands require Docker, SandVault and signed-in native clients. They
use disposable projects and isolated Hub deployments. Capture the output
before teardown. Choose new terms and a status for each held-out run.

```sh
pnpm build:wiki
node scripts/acceptance/live.mjs
node scripts/acceptance/live-ballot.mjs
node scripts/acceptance/live-workload.mjs
node scripts/acceptance/live-http.mjs "damaged baggage tag" 422
```

[The caption run](../../scripts/acceptance/live.mjs) calls the supervisor
over stdio with a scripted host. Inspect the read-only checkout, withdrawn
measurement, review provider, Hub assignment and separate acceptance row.
[The HTTP run](../../scripts/acceptance/live-http.mjs) invokes a native
Claude host with this checkout's plugin. Compare its actual tool calls and
hooks with supervisor status, the original request, route table digest,
loopback response, signed Hub output and acceptance receipt. The HTTP
service reads declarative `uc.http/1` tables. It does not execute arbitrary
application code or certify another service's behavior.

### Historical I12 direct readback on the earlier deployment

The native session `a3696898-55da-4e4e-bec5-1378095f5335` received only
`a damaged baggage tag efd9a4f7 returns 422`. All 13 host hook callbacks
succeeded. Before the first writer, three requests returned HTTP 422
(pass), 404 (missing route) and 400 (wrong value). All three satisfied
the weaker observation of receiving an HTTP response. The host rejected
an invalid read scope. The corrected dispatch edited only `routes.json`.
The similarly named legacy route already returned 422.

Codex review `00a3d460-413d-43b2-8e3c-0b1c41f8217e` accepted both
fulfillment and direct use. The native host ranked, nominated, finished
and accepted revision `3b411a4a5e2228d4762b008721870e2278cfbf36`.
The Hub signature verified. The separate acceptance store had exactly one
row for attempt `b6cadd5c-6bc7-48d8-80e1-cd329b5b51f6`. Repeating the HTTP
request against the reviewed tree returned 422. Adding a requirement about
how people felt produced a hold and zero guest runs on the amended request.

The accompanying `http422-*` files cover the code hashes, pre-dispatch
SQLite snapshot, native tool trace, signed Hub result, review journal,
acceptance row and extra-clause hold. This run used the working tree at
`74083d9560ce69b00b1ca6e3d0f8ce8858f1247b` with the listed changes.
The exported trace omits the private guest account and local plugin path.
The live verifier checked both digests before redaction.
