import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";
import { join } from "node:path";
import { claudeUsage, difference, effort, meter, models } from "../recovery/meter.mjs";

const session = "1d163782-61e6-40d2-858d-2c3246b12170";
test("the guest bundle cannot read the graph, the official solution or the hidden evaluator", () => {
  const built = buildSync({ entryPoints: [join(import.meta.dirname, "../recovery/guest.mjs")],
    write: false, platform: "node", target: "node22", bundle: true, format: "cjs", metafile: true });
  assert.equal(Object.keys(built.metafile.inputs).filter(s => /recovery\/(?:grade|solve|check|verify|world)/.test(s)).length, 0);
  const js = built.outputFiles[0].text;
  for (const needle of ["answer.json", "graph.json", "Purchases justify an unsecured", "exposureCeilingMills"]) {
    assert(!js.includes(needle), needle);
  }
  assert(js.includes("--no-session-persistence") && js.includes("ephemeral: true"));
});

test("Codex thread snapshots count request deltas exactly once and reject resets", () => {
  const { receive, result } = meter("codex");
  const binding = { type: "binding", model: models.codex, effort, session };
  receive("meter", binding);
  assert.throws(() => receive("meter", { ...binding, effort: "low" }));
  assert.throws(() => receive("meter", { ...binding, model: models.claude }));
  assert.throws(() => receive("hook", binding));
  const snapshot = usage => receive("meter", { type: "request", usage });
  const first = { input: 4000, cached: 1000, output: 40 };
  snapshot(first);
  snapshot(first);
  snapshot({ input: 8800, cached: 5000, output: 120 });
  assert.deepEqual(result.requests, [first, { input: 4800, cached: 4000, output: 80 }]);
  assert.throws(() => snapshot(first));
  assert.throws(() => difference({ input: 1, output: 0, cached: 2 }));
});

test("one Claude message can be repeated across parallel tools", () => {
  const { receive, result } = meter("claude");
  const usage = claudeUsage({ input_tokens: 4, output_tokens: 120, cache_read_input_tokens: 300,
    cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 50 } });
  for (const output of [2, 120]) receive("meter", { type: "request", id: "message", usage: { ...usage, output } });
  receive("meter", { type: "total", estimated: 1, usage });
  assert.deepEqual(result.requests, [{ input: 404, cached: 300, output: 120, created: 100, short: 50, extended: 50 }]);
  assert.equal(result.estimated, 1);
  assert.throws(() => receive("meter", { type: "request", id: "other", usage: { ...usage, cached: 9999 } }));
});
