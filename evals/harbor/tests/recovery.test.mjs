import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { buildSync } from "esbuild";
import { join } from "node:path";
import { claudeUsage, difference, effort, meter, models } from "../recovery/meter.mjs";
import { appServerSession } from "../../../scripts/workers/codex.mjs";

const session = "1d163782-61e6-40d2-858d-2c3246b12170";
test("usage observers and ephemeral mode are opt-in and do not change ordinary turns", async () => {
  const cwd = "/fixture";
  const lines = [
    { id: 1 }, { id: 2, result: { config: {} } }, { id: 3, result: { data: [{}] } },
    { id: 5, result: { thread: { id: session }, model: models.codex, cwd, reasoningEffort: effort } },
    { id: 6, result: { turn: { id: "turn" } } },
    { method: "thread/tokenUsage/updated", params: { threadId: session, turnId: "turn", tokenUsage: {
      total: { inputTokens: 555, cachedInputTokens: 233, outputTokens: 90 },
    } } },
    { method: "turn/completed", params: { threadId: session, turn: { id: "turn", status: "completed" } } },
  ].map(v => JSON.stringify(v) + "\n");
  const run = async options => {
    const sent = [];
    const mock = { stdin: { write: s => sent.push(JSON.parse(s)) }, stdout: Readable.from(lines) };
    const reply = await appServerSession(mock, cwd, { prompt: "test" }, () => {}, () => [], options);
    return { sent, reply };
  };
  const observed = [];
  const ordinary = await run();
  const study = await run({ ephemeral: true, effort, onThread: (...v) => observed.push(v),
    onUsage: usage => observed.push(usage) });
  assert.deepEqual(observed, [[session, models.codex, effort], { input: 555, cached: 233, output: 90 }]);
  const thread = study.sent.find(r => r.method === "thread/start");
  const turn = study.sent.find(r => r.method === "turn/start");
  assert.equal(thread.params.ephemeral, true);
  assert.equal(turn.params.effort, "medium");
  delete thread.params.ephemeral;
  delete turn.params.effort;
  assert.deepEqual(study, ordinary);
});

test("the Hub lease control and registry perturbations replay against the implementation", () => {
  const diagnostic = join(import.meta.dirname, "../recovery/controls/router.mjs");
  const output = execFileSync(process.execPath, ["--import", "tsx", diagnostic, "diagnostic"], {
    cwd: join(import.meta.dirname, "../../.."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const expected = readFileSync(join(import.meta.dirname, "../results/recovery/routing.json"), "utf8");
  assert.deepEqual(JSON.parse(output), JSON.parse(expected));
});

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
