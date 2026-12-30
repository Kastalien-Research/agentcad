# Managed acceptance evidence

**INCOMPLETE.** The checks below ran on the working tree of
`codex/restore-enforcement` before the split into two drafts. The managed
integration is now on `codex/verified-acceptance`, based on the enforcement
checkpoint `83b73ddc13fe64b67c7919d623b29bd0e4bbf6d8`.
That base alone does not contain these changes. Record the tested revision and
read back the saved results before assigning any product PASS.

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
It ran zero integration scenarios. The diagnostic suite passed 21 tests.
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
| I12 | PASS | Native Claude proposed the checks, dispatched one Claude SandVault worker and obtained an automatic Codex review. The target POST changed from 200 to 422. The extra unmeasurable clause held the next request before checkout. | See the HTTP readback below for the source, controls and signed result. |

## Direct use

These commands require Docker, SandVault and signed-in native clients. They
use disposable projects and isolated Hub deployments. Capture the output
before teardown. Choose new terms and a status for each held-out run.

```sh
pnpm build:wiki
node scripts/acceptance/live.mjs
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

### I12 direct readback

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
