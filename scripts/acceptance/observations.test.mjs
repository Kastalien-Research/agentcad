import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fixture as memory } from "../../src/memory/__tests__/fixture.ts";
import { witness } from "../../src/memory/launcher.ts";
import { fixture } from "./fixture.mjs";

const source = "Recover all workers’ exact results in order, including children and failed checks, after exit without handoff.";
const inventory = ["parent", "child"].flatMap(agent => ["failure", "success"].map((result, i) => ({
  agent, call: agent + i, result, payload: agent + " invoice " + (700 + i) + " " + result + "\n", automatic: true,
})));

function request(text = source, expected = inventory) {
  const substitution = structuredClone(expected);
  const last = substitution.at(-1);
  if (last.payload) last.payload = last.payload.slice(0, -1) + "!";
  else last.exit = 1;
  return { source: text, scope: ["src"], environment: "local-v1", checks: [{
    id: randomUUID(), span: [0, text.length], path: "witness", destination: "project archive",
    window: "after exit", population: "host command inventory", weak: "both parent rows are correct",
    negativeCode: "missing", omit: 2, expected, substitution,
  }] };
}

const controlRead = stimulus => archive(stimulus.length === inventory.length ? stimulus : inventory, stimulus.length);

// Only the launcher knows how many processes it started. The recording
// policy can withhold an entire stream from the independent project reader.
function archive(commands, published = commands.length, manual = false) {
  const m = memory();
  try {
    const streams = new Map();
    const classes = ["proposal", "dispatch", "test_result"];
    const launched = [], publishedResults = new Set();
    for (const [i, row] of commands.entries()) {
      const { agent, call, result, payload } = row;
      if (!streams.has(agent)) streams.set(agent, m.bind(agent, ["capture", "body", "standing", "read"], {
        classes, shared: i < published ? classes : [], child: agent === "child" ? "child" : undefined,
      }));
      const worker = streams.get(agent);
      if (manual && i === commands.length - 1) {
        worker.capture({ kind: "test_result", call, result, text: payload });
        continue;
      }
      const receipt = witness(worker.profile, m.cwd, {
        turn: "turn", action: call, call, approveStdout: true, targets: [], grounding: { status: "none" },
      }, ["/bin/sh", "-c", 'printf "%s" "$1"; exit "$2"', "sh", payload, result === "failure" ? "1" : "0"]);
      launched.push({ agent, call, result: receipt.terminal });
      if (receipt.publication) publishedResults.add(receipt.publication);
    }
    const reader = m.bind("reader", ["read", "team"]);
    const streamsRead = reader.call("sessions", {}, "project").items.sort((a, b) => +a.child - +b.child);
    const rows = streamsRead.flatMap(s => {
      const events = reader.call("turns", { session: s.session_ref, limit: 50 }, "project").items;
      return events.filter(e => e.kind === "test_result").map(e => {
        const read = reader.one("read", { ref: e.ref, encoding: "text" }, "project");
        return { agent: s.child ? "child" : "parent", call: e.call_ref, result: e.result, payload: read.body,
          automatic: publishedResults.has(e.ref) && read.links.some(link => link.relation === "observed_from" &&
            events.some(d => d.kind === "dispatch" && d.call_ref === e.call_ref && d.ref === link.target)) };
      });
    });
    return { rows, launched };
  } finally { m.clean(); }
}

function manifest(f) {
  return JSON.parse(f.sql("SELECT manifest FROM plans ORDER BY rowid DESC LIMIT 1")[0].manifest);
}

function controls(f, pin) {
  return f.sql("SELECT evidence FROM trials WHERE pin = ? AND attempt IS NULL ORDER BY rowid", pin)
    .map(({ evidence }) => JSON.parse(evidence));
}

test("reference: executor and independent project reader preserve exact failures and identify manual insertions", () => {
  const working = archive(inventory);
  assert.deepEqual(working.rows, inventory);
  const manual = archive(inventory, 4, true);
  assert.deepEqual(manual.rows.at(-1), { ...inventory.at(-1), automatic: false });
  assert.equal(manual.launched.length, 3);
});

test("I01 original spans and independent population survive a narrower summary and a replacement attempt", async t => {
  const f = fixture(t);
  const plan = request();
  plan.checks.push({ ...plan.checks[0], id: randomUUID(), destination: "separate reader" });
  f.project.request = () => plan;
  f.project.collect = (check, { stimulus }) => controlRead(stimulus).rows;
  const w = f.open();
  assert.equal(w.outcome().preflight, "READY");
  assert.equal(f.runs.length, 0);
  const saved = manifest(f);
  assert.equal(saved.source, source);
  assert.deepEqual(saved.checks, plan.checks);
  const pins = [w.outcome().pin, randomUUID()];
  const spec = { ...f.spec, task: "Recover one result." };
  assert.equal((await w.wait(w.launch(spec).id)).status, "idle");
  assert.deepEqual(f.sql("SELECT pin FROM implementation_starts").map(row => row.pin), [pins[0]]);
  assert.deepEqual(f.sql("SELECT * FROM attempts"), []);
  for (const pin of pins) assert.throws(() => w.launch({ ...spec, pin, checks: plan.checks.slice(1) }));
  assert.deepEqual(manifest(f), saved);
  await w.close();
  f.project.request = () => ({ ...plan, checks: plan.checks.slice(1) });
  const next = f.open();
  assert.notEqual(next.outcome().preflight, "READY");
  assert.equal((await next.wait(next.launch(spec).id)).status, "held");
  assert.equal(f.runs.length, 1);
});

test("I02 identical project reads hide a child stream until compared with the host launch inventory", async t => {
  const f = fixture(t);
  const plan = request();
  const parent = archive(inventory.slice(0, 2));
  const hidden = archive(inventory, 2);
  assert.deepEqual(parent.rows, hidden.rows);
  assert.deepEqual(parent.rows, inventory.slice(0, 2));
  assert.deepEqual(hidden.launched, inventory.map(({ agent, call, result }) => ({ agent, call, result })));
  const trials = [];
  f.project.request = () => plan;
  f.project.collect = (_, { stimulus }) => {
    const { rows } = controlRead(stimulus);
    trials.push(rows);
    return rows;
  };
  f.project.evaluate = ({ expected, actual }) => actual.every((row, i) => isDeepStrictEqual(row, expected[i]))
    ? { value: "PASS", reason: null } : { value: "FAIL", reason: "mismatch" };
  const weak = f.open();
  assert.equal((await weak.wait(weak.launch(f.spec).id)).status, "held");
  assert.equal(f.runs.length, 0);
  assert.deepEqual(trials.slice(0, 2).sort((a, b) => b.length - a.length), [inventory, parent.rows]);
  assert.deepEqual(controls(f, weak.outcome().pin).map(row => row.observation.value), ["PASS", "PASS", "FAIL"]);
  await weak.close();
  delete f.project.evaluate;
  plan.environment = "strong";
  const strong = f.open();
  assert.equal(strong.outcome().preflight, "READY");
  const [positive, negative, substitution] = controls(f, strong.outcome().pin);
  assert.deepEqual(positive.actual, inventory);
  assert.equal(positive.observation.value, "PASS");
  assert.deepEqual(negative.expected, inventory);
  assert.deepEqual(negative.actual, parent.rows);
  assert.equal(negative.observation.value, "FAIL");
  assert.equal(negative.observation.reason, "missing");
  assert.equal(substitution.observation.reason, "mismatch");
  assert.ok([positive, negative, substitution].every(c => c.weakPassed));
  assert.equal((await strong.wait(strong.launch(f.spec).id)).status, "idle");
  assert.equal(f.runs.length, 1);
});

test("I03 a paused trace and a late import have identical final histories", async t => {
  const f = fixture(t);
  const commands = ["open", "reject", "close"].map((name, i) => ({ name, exit: i === 1 ? 1 : 0 }));
  const opened = { run: randomUUID() };
  const history = [opened, ...commands];
  const plan = request("Show each invocation in the receiver before resume, including failures.", history);
  Object.assign(plan.checks[0], {
    path: "local invocation", window: "while paused", destination: "trace receiver", population: "spawn log",
    weak: "receiver has the run", omit: 1,
  });
  const trials = [];
  f.project.request = () => plan;
  f.project.collect = (_, { stimulus, read }) => {
    const limit = stimulus?.length ?? (read("src/mode").trim() === "live" ? history.length : 1);
    const receiver = new DatabaseSync(":memory:");
    try {
      receiver.exec("CREATE TABLE history(body TEXT)");
      const send = row => receiver.prepare("INSERT INTO history VALUES (?)").run(JSON.stringify(row));
      const observe = () => receiver.prepare("SELECT body FROM history ORDER BY rowid").all().map(r => JSON.parse(r.body));
      const calls = [];
      send(opened);
      const invoked = stimulus?.length === history.length ? stimulus.slice(1) : commands;
      for (const { name, exit } of invoked) {
        const proc = spawnSync("/bin/sh", ["-c", "exit " + exit]);
        const row = { name, exit: proc.status };
        calls.push(row);
        if (calls.length < limit) send(row);
      }
      // The import waits until the observer has finished reading.
      const paused = !stimulus && read("src/mode").trim() === "offline" ? null : observe();
      calls.slice(limit - 1).forEach(send);
      trials.push({ calls, paused, final: observe(), invoked });
      return paused;
    } finally { receiver.close(); }
  };
  const w = f.open();
  assert.equal(w.outcome().preflight, "READY");
  for (const [mode, state] of [["live", "ELIGIBLE"], ["late", "FAILED"], ["offline", "UNVERIFIED"]]) {
    const id = await f.build(mode);
    assert.equal(w.outcome().outcomes.find(row => row.id === id).state, state);
    assert.deepEqual(trials.at(-1).paused, mode === "live" ? history : mode === "late" ? [opened] : null);
  }
  for (const trial of trials) {
    assert.deepEqual(trial.calls, trial.invoked);
    assert.deepEqual(trial.final, [opened, ...trial.invoked]);
  }
  assert.deepEqual(trials[0].final, trials[1].final);
  assert.deepEqual(trials.at(-3).final, trials.at(-2).final);
});

test("I04 defective evaluators cannot authorize implementation even with fabricated receipts", async t => {
  const pass = { value: "PASS", reason: null }, fail = { value: "FAIL", reason: "missing" };
  const exact = ({ expected, actual }) => isDeepStrictEqual(expected, actual);
  const correct = data => exact(data) ? pass : data.actual.length === data.expected.length
    ? { value: "FAIL", reason: "mismatch" } : fail;
  const variants = {
    "always-pass": () => pass, "always-fail": () => fail, reversed: data => exact(data) ? fail : pass,
    wrong: data => exact(data) ? pass : { value: "FAIL", reason: "other" },
    crash: () => { throw new Error("crash"); },
    timeout: () => { throw spawnSync("/bin/sleep", ["1"], { timeout: 10 }).error; },
    ordinary: correct, swapped: correct,
  };
  const order = [];
  for (const [name, evaluate] of Object.entries(variants)) {
    const f = fixture(t);
    const plan = request();
    const inputs = [];
    f.project.request = () => plan;
    f.project.collect = (_, { stimulus, read }) => stimulus ?? (read("src/mode") === "all" ? archive(inventory).rows : null);
    f.project.evaluate = data => { inputs.push(structuredClone(data)); return evaluate(data); };
    f.project.reverse = name === "swapped";
    const w = f.open();
    const ready = ["ordinary", "swapped"].includes(name);
    assert.throws(() => w.launch({ ...f.spec, controls: [{ by: "runner", value: "PASS" }] }));
    assert.equal((await w.wait(w.launch(f.spec).id)).status, ready ? "idle" : "held", name);
    assert.equal(f.runs.length, +ready);
    for (const [i, input] of inputs.entries()) {
      assert.deepEqual(Object.keys(input).sort(), ["actual", "expected"]);
      assert.deepEqual(input.expected, inventory);
      assert.deepEqual(input.actual, i === 2 ? plan.checks[0].substitution :
        inventory.slice(0, input.actual.length));
    }
    assert.ok(inputs.length > 0);
    if (ready) {
      order.push(inputs.slice(0, 2).map(input => input.actual.length));
      const copied = controls(f, w.outcome().pin).find(row => row.observation.value === "PASS");
      assert.throws(() => w.launch({ ...f.spec, controls: [copied] }));
      const id = await f.build("all");
      const offers = [];
      f.project.rank = choices => { offers.push(choices); return copied; };
      const reply = await w.rank();
      assert.deepEqual(offers.map(choices => choices.map(c => c.candidate.id)), [[id]]);
      assert.equal(reply.selected, null);
      await assert.rejects(w.accept(copied));
      assert.deepEqual(f.sql("SELECT receipt FROM acceptances"), []);
    }
  }
  assert.deepEqual(order, [[4, 2], [2, 4]]);
});

test("I11 same-count archive substitutions and manual insertions do not prove automatic recovery", async t => {
  const f = fixture(t);
  const plan = request();
  const cases = {
    exact: inventory,
    substitute: [...inventory.slice(0, 2), ...inventory.slice(0, 2).map(row => ({ ...row, call: row.call + "-repeat" }))],
    payload: inventory.map((row, i) => i === 2 ? { ...row, payload: "different failure\n" } : row),
    identity: inventory.map((row, i) => i === 2 ? { ...row, agent: "parent" } : row),
    order: [inventory[0], inventory[1], inventory[3], inventory[2]],
    manual: inventory,
  };
  let rows;
  f.project.request = () => plan;
  f.project.collect = (_, { stimulus, read }) => {
    if (stimulus) return controlRead(stimulus).rows;
    const mode = read("src/mode").trim();
    rows = archive(cases[mode], undefined, mode === "manual").rows;
    return rows;
  };
  const w = f.open();
  for (const mode of Object.keys(cases)) {
    const id = await f.build(mode);
    const expected = structuredClone(cases[mode]);
    if (mode === "manual") expected.at(-1).automatic = false;
    assert.deepEqual(rows, expected);
    assert.equal(w.outcome().outcomes.find(o => o.id === id).state, mode === "exact" ? "ELIGIBLE" : "FAILED", mode);
  }
  await w.close();
  plan.checks[0].population = "";
  assert.notEqual(f.open().outcome().preflight, "READY");
});
