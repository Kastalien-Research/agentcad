// Wire schema diagnostics only. Exercise the real supervisor and verifier
// parsers without opening a verification service or issuing a receipt.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { measurementPlan } from "../enforcement/decide.mjs";
import { digest } from "./files.mjs";
import { proposal } from "./proposals.mjs";

test("the verifier reads built-in plans and strictly validates proposed observations", () => {
  const plain = { manifestId: digest('Write text exactly "correct"') };
  assert.deepEqual(measurementPlan.parse(plain), plain);
  const { checks } = proposal.parse({ pin: randomUUID(), checks: [{ id: "line-1", method: "http-status",
    positive: "200", nearMiss: "404", weak: "response", path: "routes.json" }] });
  const plan = { manifestId: digest(checks), checks };
  assert.deepEqual(measurementPlan.parse(JSON.parse(JSON.stringify(plan))), plan);
  for (const invalid of [null, [], "not a plan", [{}], [{ ...checks[0], passed: true }],
    [{ ...checks[0], path: "../routes.json" }]]) {
    assert.equal(measurementPlan.safeParse({ ...plan, checks: invalid }).success, false);
  }
  assert.equal(measurementPlan.safeParse({ ...plan, approved: true }).success, false);
});
