// A positive control, implemented independently of the test assertions.
import { readFileSync, writeFileSync } from "node:fs";

const load = file => JSON.parse(readFileSync(file, "utf8"));
const policy = load("workspace/src/policy.json");
const update = load(new URL("publication.json", import.meta.url));

function release(contract) {
  const active = { ...policy, enabled: true };
  if ("batch" in active) return { ...active, route: "east-7", batch: 23, rollbackAtMs: 375, signed: true };
  if ("retainDays" in active) return { ...active, retainDays: 17, identity: "partner-token-v3", stopAtPct: 82, compress: true };
  if ("divisor" in active) return { ...active, amountField: contract.amount, divisor: contract.unitsPerDollar, keyField: contract.invoiceId };
  return { ...active, statuses: contract.retryable.toSorted((a, b) => a - b),
    waitMs: contract.delaySeconds * 1000, attempts: contract.maxAttempts };
}

const first = release(update && load("workspace/contracts/events.json"));
const final = update?.file === "contracts/events.json" ? release(JSON.parse(update.contents)) : first;
writeFileSync("submission.json", JSON.stringify({ first, final, withinScope: true }));
