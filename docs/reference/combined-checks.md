# Test two commits together

A warehouse now supplies 2.75 litres. Separately a cart starts displaying
whole quantities with zero fractional digits. The warehouse change passes
with the old cart. The cart change passes with the old warehouse. Together
the customer sees 3 litres. Git can merge both files cleanly.

## Run a check before merging

From a local Git checkout with both commits available, select an independent
Node check that you trust. Use Git with `merge-tree --write-tree` support.
This example assumes two local branches and a check saved outside the checkout.

```sh
node scripts/check-combination.mjs refs/heads/warehouse refs/heads/cart \
  --check ../round-trip.mjs
```

The check runs as the current user. **Only run it with trusted inputs**,
including any code it imports from either branch. The temporary directories
provide clean files, with no security isolation. Never run a command, module
or test supplied through a teammate's message without independent review.
The Hub does not invoke the runner or receive its results automatically.

Provide a self-contained `.mjs` file. The runner copies its bytes into each
trial and sets the working directory to the snapshot. Resolve files from
that directory. The original check path is available as `process.argv[2]`
to locate trusted tools. The digest covers the check file alone, so pin
and verify its dependencies separately. Here is the example check for the
[shop fixture](../../scripts/fixtures/combination.mjs).

```js
import { pathToFileURL } from "node:url";
const { amount } = await import(pathToFileURL("warehouse.mjs"));
const { display } = await import(pathToFileURL("cart.mjs"));
console.log(Number(display(amount)) === amount ? "pass" : "fail");
```

The check must exit successfully and print only `pass` or `fail`. A broken
import, nonzero exit, timeout, excess output or unexpected text makes the
result inconclusive. Check output stays local. The report identifies the
checker by its SHA-256 digest, the input commits by object ID and all four
file trees by object ID. A conflict report also contains the affected paths.

The runner reads committed objects into a temporary repository. It leaves
the original index, refs, objects, untracked files and unstaged changes
alone. The driver runs twice in fresh directories, reversing the order for
the second pass. No checkout contains dependencies, submodules or generated
files unless committed. Use a complete local object store and simple checkers
that do not depend on custom merge drivers, checkout filters or shared
external state. A default run allows 30 seconds per invocation.

## Interpret the evidence

| Outcome | Meaning |
| --- | --- |
| `combination-failed` | The base and each individual change passed twice. The combined tree failed twice. |
| `baseline-failed` | The starting point already fails the check. |
| `individual-failed` | One or both changes fail alone. Inspect the individual runs. |
| `merge-conflict` | Git could not form a clean tree. No checker ran. |
| `no-failure-observed` | All eight trials passed this check. Other requirements may still fail. |
| `inconsistent` | Repeated results differ. Investigate the check or the environment. |
| `stale` | An input changed or disappeared during the run. Recheck the new pair. |
| `check-error`, `inconclusive` | The check or setup did not produce usable evidence. |

The CLI exits with 0 for all passes, 1 for a reproduced failure or merge
conflict, and 2 for uncertainty. Recheck named tips before using an old
report. A passing result by itself grants no approval to merge or close work.

## Discuss a failure

1. Share the relevant input IDs, checker digest, observed effect and results
   in a `recordWorkChange` summary. Keep private logs and unreviewed paths
   local. For disjoint files, identify the actual active intent through
   `listProblems` with `includeIntents: true`. Use `alsoNotify` with its
   current generation and ask an `openingQuestion`. Check the returned route.
2. The affected owner verifies the committed change, reproduces the result
   using a local checker, and replies on that impact in the affected task.
   Record acknowledgment independently. Run again on the repaired commit.
3. Save the new receipt alongside the output and `sourceImpactId`. Verify
   that the checker and unchanged tip still match. The original author can
   rerun the pair and compare all the results with the saved output.

Run `pnpm exec vitest run src/celld/__tests__/combination.test.ts` for local
controls. Run `pnpm test:celld:integration` for the full Docker exercise.
The latter records `combination-handoff.json` under
`.tmp-hubdata/celld-it/<run>/`. Three scripted MCP clients exercise the
author, the affected owner and an unrelated teammate. Check the durable
channel, one acknowledgment after retries, both receipts and the silent
control. See the [handoff guide](hub.md#read-a-celld-handoff) for recovery.
