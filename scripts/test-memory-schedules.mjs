import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./memory-fixture.mjs";

test("1,000 deterministic delivery schedules preserve exactly one admission or an explicit refusal", (t) => {
  const f = fixture(t, { policy: { features: ["capture", "history", "bodies", "sharing"] } });
  const a = f.client();
  const reader = f.client({ actor: "reader", audience: "project", permissions: ["read"] });
  const ledger = new Map();
  let state = 0x10af7;
  function random(bound) {
    state = (1664525 * state + 1013904223) % 4294967296;
    return state % bound;
  }
  for (let i = 0; i < 1000; i++) {
    const key = "source" + random(79);
    const choice = random(12);
    const prior = ledger.get(key);
    if (choice === 0) {
      f.restart();
      f.advance(1);
    }
    if (choice === 1) {
      a("withdraw", { native: key });
      ledger.set(key, { withdrawn: true });
      continue;
    }
    const text = "observation " + key + (choice === 2 ? " conflict" : "");
    const attempt = () => a.capture(key, { text }, choice === 3 ? "retry" + i : key);
    if (prior?.withdrawn) assert.throws(attempt, /UNAVAILABLE/);
    else if (prior && prior.text !== text) assert.throws(attempt, /KEY_REUSED/);
    else {
      const result = attempt();
      if (prior) {
        assert.equal(result.ref, prior.ref);
        assert.equal(result.publication, prior.publication);
        assert.equal(result.replayed, true);
      } else {
        ledger.set(key, { text, ref: result.ref, publication: result.publication });
      }
    }
  }
  const expected = [...ledger.values()].filter((e) => !e.withdrawn);
  const params = { terms: ["observation"], limit: 50 };
  const items = [];
  let cursor;
  do {
    const page = reader("search", { ...params, cursor });
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(items.map((item) => item.ref).sort(), expected.map((e) => e.publication).sort());
});

test("a separate, trusted exposure witness cannot confirm another context or a stale packet", (t) => {
  const f = fixture(t);
  const a = f.client({ task: "case" });
  const witness = f.client({ task: "case", producer: "host-boundary", permissions: ["exposure"] });
  const lead = a("report", {
    statement: "falsifiable hypothesis",
    claim: { subject: "invoice", predicate: "units", value: "cents" },
    evidence: [],
    falsifier: "check decimal",
  });
  const { packet } = a("state").resource;
  const event = { packet, stage: "included", placement: "tool_context", context: "initial" };
  assert.throws(() => a("recordExposure", event), /UNAUTHENTICATED/);
  assert.throws(() => witness("recordExposure", { ...event, context: "other" }), /FENCED/);
  assert.equal(witness("recordExposure", event, "proof").current, true);
  assert.throws(() => witness("recordExposure", { ...event, stage: "submitted" }, "proof"), /KEY_REUSED/);
  a("challenge", { prior: lead.ref, reason: "counterexample", evidence: [] });
  assert.throws(() => witness("recordExposure", event), /STALE_VIEW/);
});
