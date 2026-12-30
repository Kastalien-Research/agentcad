import assert from "node:assert/strict";
import test from "node:test";
import { contrast, crossings, cycle, decision, projectInterval } from "../recovery/view/economics.mjs";

test("reusing a project does not narrow a reliability interval", () => {
  const sample = [1, 2, 3, 4].map(seed => ({ seed, scores: { reward: 1 } }));
  const estimate = projectInterval(sample);
  assert.equal(estimate.n, 4);
  assert.equal(estimate.high, 1);
  assert(estimate.low > .3 && estimate.low < .33);
  assert.deepEqual(projectInterval([...sample, ...sample]), estimate);
  assert.equal(projectInterval([]).low, null);
});

test("quiet and event probabilities are mixed before dividing by success", () => {
  const policy = { quiet: 1, event: 4, q: 1, r: .5 };
  assert.deepEqual(cycle(policy, .5), { cost: 2.5, success: .75, k: 2.5 / .75 });
  assert.equal(cycle({ ...policy, r: 0 }, 1).k, null);
  assert.equal(decision(policy, policy, .01, .9), "Neither meets the requirement");
});

test("solve either direction, two crossings, endpoints and no crossing", () => {
  const a = { quiet: 1, event: 3, q: 1, r: 1 };
  const b = { quiet: 2, event: 2, q: 1, r: 1 };
  assert.deepEqual(crossings(a, b).roots, [.5]);
  assert.deepEqual(crossings(b, a).roots, [.5]);
  assert.deepEqual(crossings(a, { ...b, event: 4 }).roots, []);
  assert.deepEqual(crossings(a, { ...b, quiet: 1 }).roots, [0]);
  assert.equal(crossings(a, a).coincident, true);
  assert.equal(crossings({ ...a, q: 0, r: 0 }, a).coincident, false);
  // (1 + 2p)(1 - .5p) = 1.1875 + .5p
  assert.deepEqual(crossings(a, { quiet: 1.1875, event: 1.6875, q: 1, r: .5 }).roots, [.25, .75]);
  assert.deepEqual(crossings({ ...a, r: 0 }, { ...b, r: 0 }).roots, [.5]);
  assert.equal(decision(a, b, .25, .95), "Unaided preferred");
  assert.equal(decision(a, b, .75, .95), "Guided preferred");
  assert.equal(decision(a, { ...b, r: .90 }, 1, .85), "Cost and reliability disagree");
});

test("the report prices unsuccessful attempts and never divides by zero", () => {
  const row = (arm, cost, reward) => ({ arm, costs: { observed: cost }, scores: { reward }, ms: 100 });
  const r = contrast([row("unaided", 3, 0), row("unaided", 2, 1), row("perfect", 1, 0)], "observed");
  assert.equal(r.u.cost, 5);
  assert.equal(r.g.cost, null);
  assert.equal(r.budget, -1);
  assert.equal(contrast([row("unaided", 1, 0), row("perfect", 2, 1)], "observed").budget, null);
});
