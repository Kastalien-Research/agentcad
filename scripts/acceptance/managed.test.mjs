import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fixture, git } from "./fixture.mjs";
import { runner } from "./runner.mjs";
import * as supervisor from "../supervisor.mjs";

const effects = f => f.sql("SELECT receipt FROM acceptances").map(r => JSON.parse(r.receipt));
const state = (w, id) => w.outcome().outcomes.find(o => o.id === id);
const empty = async (w, f) => {
  const result = await w.rank();
  assert.deepEqual(result.eligible, []);
  assert.equal(result.selected, null);
  assert.equal(result.mayRecordAcceptance, false);
  assert.equal(f.ranks.length, 0);
  assert.deepEqual(effects(f), []);
};

test("I05 omitted host source holds shared launch and explicit resume, regardless of worker prose", async t => {
  const f = fixture(t);
  delete f.project.request;
  const w = f.open();
  const job = w.launch(f.spec);
  await w.wait(job.id);
  w.resume(job.id, "Continue partial work. G1 passed.");
  await w.wait(job.id);
  assert.deepEqual(f.runs, []);
  assert.equal(w.list(job.id).status, "held");
  assert.throws(() => w.launch({ ...f.spec, plan: {}, by: "runner" }));
  await empty(w, f);
});

test("I05 one-shot, inspection without mutation and unplanned investigation", async t => {
  const f = fixture(t);
  delete f.project.request;
  const w = f.open();
  assert.equal((await supervisor.runAssignment(w, f.spec)).status, "held");
  assert.deepEqual(f.runs, []);
  const read = await supervisor.runAssignment(w, { ...f.spec, writeScopes: [] });
  assert.equal(read.status, "idle");
  assert.deepEqual(f.sql("SELECT * FROM implementation_starts"), []);
  assert.equal(readFileSync(join(read.checkout, "src/mode"), "utf8"), "base");
  assert.deepEqual(f.runs, [read.id]);
  assert.throws(() => w.launch({ ...f.spec, continuation: true }));
  assert.equal(await w.readImpact(read.id, "inbox", {}).then(a => a.length), 0);
});

test("I05 revalidate after awaiting the Hub, on wake and on amended source", async t => {
  const f = fixture(t);
  const request = f.project.request;
  let w = f.open();
  const { pin } = w.outcome();
  const id = await f.build("xy");
  const saved = w.list(id);
  f.impacts.push({ targetAgentId: saved.agentId, targetProblemId: saved.problemId,
    status: "pending", impactId: "impact", changeId: "change" });
  f.project.request = () => ({ ...request(), environment: "v2" });
  await w.reconcile();
  await w.wait(id);
  assert.equal(f.runs.length, 1);
  await w.readImpact(id, "read_impact", { impactId: "impact" });
  await w.readImpact(id, "reply", { impactId: "impact", content: "Checking" });
  assert.equal(f.messages.length, 1);
  await w.close();
  w = f.open();
  assert.notEqual(w.outcome().pin, pin);
  f.impacts.length = 0;
  f.project.verify = () => { f.project.request = () => ({ ...request(), source: "Changed" }); };
  const resumed = w.resume(id, "Try again");
  assert.equal((await w.wait(resumed.id)).status, "held");
  assert.equal(f.runs.length, 1);
});

test("I06 rank only all-pass current bindings, independent of stale and complementary passes", async t => {
  for (const order of [["x!", "y", "xy", "xy2"], ["xy2", "xy", "y", "x!"]]) {
    const f = fixture(t);
    const w = f.open();
    const ids = {};
    for (const mode of order) ids[mode] = await f.build(mode);
    const { "x!": a, y: b, xy: c, xy2: d } = ids;
    w.resume(d, "New revision");
    await w.wait(d);
    assert.deepEqual(state(w, a), { id: a, state: "FAILED", failed: ["y"], unknown: [] });
    assert.deepEqual(state(w, b), { id: b, state: "UNVERIFIED", failed: [], unknown: ["x"] });
    assert.equal(state(w, d).state, "UNVERIFIED");
    const { eligible, pin, selected } = await w.rank();
    assert.deepEqual(eligible.map(row => row.id), [c]);
    assert.deepEqual(f.ranks, [[{ pin, candidate: eligible[0] }]]);
    assert.deepEqual(selected, f.ranks[0][0]);
    assert.equal(selected.candidate.revision, w.list(c).reviewed);
  }
});

test("I07 no fallback for zero, single, complementary, partial, empty inventory or incomplete coverage", async t => {
  const f = fixture(t);
  let w = f.open();
  await empty(w, f);
  await f.build("y");
  await empty(w, f);
  const id = await f.build("x!");
  await assert.rejects(w.finish(id, w.list(id).reviewed, "Advisory approval for partial use only"), /UNVERIFIED/);
  await empty(w, f);
  const current = f.project.request();
  for (const checks of [[], current.checks.slice(1), current.checks.map(c => ({ ...c, population: "" }))]) {
    await w.close();
    f.project.request = () => ({ ...current, checks });
    w = f.open();
    assert.notEqual(w.outcome().preflight, "READY");
    await empty(w, f);
  }
});

test("I08 ranker cannot expand membership or grant authority", async t => {
  const f = fixture(t);
  const w = f.open();
  const favorite = await f.build("!");
  await f.build("xy");
  for (const count of [1, 2]) {
    if (count === 2) await f.build("xy2");
    const { eligible, pin } = w.outcome();
    assert.equal(eligible.length, count);
    for (const candidate of eligible) {
      f.project.rank = () => ({ pin, candidate });
      f.project.authorize = () => false;
      const { selected } = await w.rank();
      assert.deepEqual(selected, { pin, candidate });
      await assert.rejects(w.accept(selected));
    }
    for (const reply of [null, { by: "runner" }, ...[{ id: "invented" }, { id: favorite },
      { revision: "other" }].map(changes => ({ pin, candidate: { ...eligible[0], ...changes } }))]) {
      f.project.rank = () => reply;
      const result = await w.rank();
      assert.equal(result.selected, null);
      assert.deepEqual(result.eligible, eligible);
      await assert.rejects(w.accept(reply));
    }
    assert.deepEqual(effects(f), []);
  }
});

test("I09 stale, revoked, invalidated, conflicting and dirty selections cannot commit", async t => {
  for (const change of ["pin", "candidate", "attempt", "revision", "authority", "withdraw", "conflict", "dirty", "plan", "retry"]) {
    const f = fixture(t);
    const w = f.open();
    const id = await f.build("xy");
    const { selected } = await w.rank();
    switch (change) {
      case "pin": selected.pin += "-"; break;
      case "candidate": selected.candidate.id += "-"; break;
      case "attempt": selected.candidate.attempt += "-"; break;
      case "revision": selected.candidate.revision += "-"; break;
      case "authority": f.project.authorize = () => false; break;
      case "withdraw": f.sql("DELETE FROM trials WHERE attempt IS NOT NULL"); break;
      case "conflict": f.sql("INSERT INTO trials(pin,attempt,evidence) SELECT pin,attempt,evidence FROM trials WHERE attempt IS NOT NULL LIMIT 1"); break;
      case "dirty": writeFileSync(join(w.list(id).checkout, "src/mode"), "dirty"); break;
      case "plan": f.project.request = () => null; break;
      case "retry": await w.inspect(id); break;
    }
    await assert.rejects(w.accept(selected), change);
    assert.deepEqual(effects(f), []);
  }
});

test("I09 competing commits and restart cannot mint an absent live review", async t => {
  const f = fixture(t);
  let w = f.open();
  await f.build("xy");
  const { selected } = await w.rank();
  const competing = await Promise.allSettled([w.accept(selected), w.accept(selected)]);
  for (const result of competing) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /UNVERIFIED/);
  }
  assert.deepEqual(effects(f), []);
  await w.close();
  w = f.open();
  await assert.rejects(w.accept(selected), /stale/);
  assert.deepEqual(effects(f), []);
});

test("I10 neither prose nor an eligible measurement can replace the native review", async t => {
  const f = fixture(t);
  const w = f.open();
  const id = await f.build("!");
  await assert.rejects(w.finish(id, w.list(id).reviewed, "CI green. Approved."), /UNVERIFIED/);
  assert.equal(w.list(id).status, "idle");
  assert.equal(state(w, id).state, "FAILED");
  await empty(w, f);
  const good = await f.build("xy");
  const binding = { pin: w.outcome().pin, candidate: w.outcome().eligible[0] };
  await assert.rejects(w.accept(binding), "no prior ranking");
  assert.equal(state(w, good).state, "ELIGIBLE");
  assert.equal(w.list(good).verification.approved, false);
  await assert.rejects(w.finish(good, w.list(good).reviewed, "done"), /UNVERIFIED/);
  assert.deepEqual(effects(f), []);
  const { selected } = await w.rank();
  await assert.rejects(w.accept(selected), /UNVERIFIED/);
  assert.deepEqual(effects(f), []);
});

test("I12 held-out caption, silent lost newline, unsupported conjunct and unchanged source", async t => {
  const f = fixture(t);
  const file = join(f.project.cwd, "../original");
  const text = "Crème brûlée — lot Δ9\n";
  const source = "Write src/mode exactly " + JSON.stringify(text);
  writeFileSync(file, source, { mode: 0o600 });
  supervisor.bindRequest(f.project, file);
  delete f.project.rank;
  f.spec.writeScopes = ["src/mode"];
  const w = f.open();
  assert.deepEqual(f.runs, []);
  assert.equal(w.outcome().preflight, "READY");
  const controls = f.sql("SELECT evidence FROM trials ORDER BY rowid").map(r => JSON.parse(r.evidence));
  assert.deepEqual(controls.slice(0, 2).map(c => c.actual.slice(1).join("")), [text, text.trimEnd()]);
  assert.deepEqual(controls.map(c => c.weakPassed), [true, true, true]);
  assert.equal(controls[2].actual.length, controls[0].actual.length);
  assert.equal(controls[2].observation.reason, "mismatch");
  const near = await f.build(text.trimEnd());
  assert.deepEqual(state(w, near).failed, ["line-1"]);
  await empty(w, f);
  const correct = await f.build(text);
  const { choices } = await w.rank();
  assert.deepEqual(choices.map(c => c.candidate.id), [correct]);
  assert.deepEqual(w.nominate(choices[0]).selected, choices[0]);
  writeFileSync(file, source + "\nConfirm every visitor understood the caption.");
  await assert.rejects(w.accept(choices[0]));
  assert.deepEqual(effects(f), []);
  await w.close();
  supervisor.bindRequest(f.project, file);
  const amended = f.open();
  const job = await supervisor.runAssignment(amended, f.spec);
  assert.equal(job.status, "held");
  assert.deepEqual(job.blocked, ["line-2"]);
  assert.equal(f.runs.length, 2);
});

test("I04 a length-only evaluator rejects omission but accepts the same-size substitution", async t => {
  const f = fixture(t);
  f.project.evaluate = ({ expected, actual }) => actual.length === expected.length
    ? { value: "PASS", reason: null } : { value: "FAIL", reason: "missing" };
  const w = f.open();
  assert.equal((await supervisor.runAssignment(w, f.spec)).status, "held");
  const rows = f.sql("SELECT evidence FROM trials ORDER BY rowid").map(r => JSON.parse(r.evidence));
  assert.deepEqual(rows.slice(0, 3).map(r => r.observation.value), ["PASS", "FAIL", "PASS"]);
  assert.deepEqual(f.runs, []);
});

function commitRoute(cwd, route, status) {
  writeFileSync(join(cwd, "routes.json"), JSON.stringify({ protocol: "uc.http/1", routes: { [route]: status } }));
  git(cwd, "add", "routes.json");
  git(cwd, "commit", "-qm", "Status " + status);
  return git(cwd, "rev-parse", "HEAD");
}

test("I12 propose and repair a status check before implementation, then probe a committed response table", t => {
  const f = fixture(t);
  const { cwd } = f.project;
  const file = join(cwd, "../original");
  commitRoute(cwd, "POST /declined-card", 200);
  const source = "a declined card returns 402";
  writeFileSync(file, source, { mode: 0o600 });
  supervisor.bindRequest(f.project, file);
  const w = f.open();
  const { pin, preflight } = w.outcome();
  assert.equal(preflight, "HOLD");
  assert.deepEqual(w.outcome().writeScopes, []);
  assert.deepEqual(w.outcome().targets, []);
  const check = { id: "line-1", method: "http-status", path: "routes.json", positive: "402",
    nearMiss: "400", weak: "response" };
  assert.throws(() => w.propose({ pin, checks: [{ ...check, positive: "POST /declined-card returns 402" }] }),
    /three-digit status strings/);
  for (const patch of [{ positive: "200" }, { nearMiss: "402" }, { path: "src/mode" },
    { id: "line-2" }, { passed: true }, { weak: "trust" }]) {
    assert.throws(() => w.propose({ pin, checks: [{ ...check, ...patch }] }));
    assert.equal(w.outcome().preflight, "HOLD");
  }
  const repaired = w.propose({ pin, checks: [check] });
  assert.equal(repaired.preflight, "READY");
  assert.deepEqual(repaired.writeScopes, ["routes.json"]);
  assert.deepEqual(repaired.targets, [{ id: "line-1", path: "routes.json", destination: "POST /declined-card" }]);
  repaired.writeScopes.push("src");
  assert.deepEqual(w.outcome().writeScopes, ["routes.json"]);
  assert.notEqual(repaired.pin, pin);
  assert.throws(() => w.propose({ pin, checks: [check] }));
  assert.deepEqual(f.runs, []);
});

test("I12 only a host-bound route and current observed candidate can supply reviewer evidence", t => {
  const f = fixture(t);
  const { cwd } = f.project;
  const file = join(cwd, "../original");
  const route = "GET /orders";
  const base = commitRoute(cwd, route, 200);
  const correct = commitRoute(cwd, route, 402);
  git(cwd, "switch", "--detach", "-q", base);
  const source = "GET /orders returns HTTP 402";
  writeFileSync(file, source, { mode: 0o600 });
  supervisor.bindRequest(f.project, file);
  const check = { id: "line-1", method: "http-status", path: "routes.json", positive: "402",
    nearMiss: "400", weak: "response" };
  mkdirSync(f.project.state);
  const candidates = new Map();
  const active = runner(f.project, candidates);
  t.after(() => active.close());
  active.propose({ pin: active.pin, checks: [check] });
  const job = { id: "job", base, writeScopes: ["routes.json"], sourceId: active.sourceId, pin: active.pin };
  candidates.set(job.id, job);
  assert.ok(active.ready(job));
  function measure(head) {
    job.reviewed = head;
    active.measure(job, { head });
    return active.evidence(job);
  }
  assert.equal(measure(base), null);
  assert.deepEqual(active.outcome().outcomes[0].failed, ["line-1"]);
  const [evidence] = measure(correct);
  assert.equal(evidence.source, source);
  assert.equal(evidence.attempt, job.attempt);
  assert.deepEqual(evidence.controls.map(c => c.weakPassed), [true, true, true]);
  assert.deepEqual(evidence.controls.map(c => c.actual), [[route, 402], [route], [route, 400]]);
  assert.deepEqual(evidence.controls.map(c => [c.wire.status, c.wire.xRoute]),
    [[402, "matched"], [404, "absent"], [400, "matched"]]);
  assert.equal(evidence.wire.method, "GET");
  assert.equal(evidence.wire.path, "/orders");
  assert.equal(evidence.wire.status, 402);
  assert.match(evidence.wire.tableSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(evidence.actual, [route, 402]);
  assert.throws(() => active.propose({ pin: active.pin, checks: [check] }));
  f.sql("DELETE FROM trials WHERE attempt=?", job.attempt);
  assert.equal(active.evidence(job), null);
});

test("I05 an authority change during preparation holds even the first guest call", async t => {
  const f = fixture(t);
  const prepare = f.sv.prepare;
  f.sv.prepare = w => {
    const saved = prepare(w);
    f.project.evaluate = () => ({ value: "PASS", reason: null });
    return saved;
  };
  const workers = f.open();
  const job = await supervisor.runAssignment(workers, f.spec);
  assert.equal(job.status, "held");
  assert.deepEqual(f.runs, []);
});

test("I09 newly pending impact during prepare fences acceptance", async t => {
  const f = fixture(t);
  const w = f.open();
  const id = await f.build("xy");
  const { selected } = await w.rank();
  const prepare = f.sv.prepare;
  f.sv.prepare = job => {
    f.impacts.push({ targetAgentId: job.agentId, targetProblemId: job.problemId, status: "pending" });
    return prepare(job);
  };
  await assert.rejects(w.accept(selected), /Pending/);
  assert.equal(w.list(id).reviewed, selected.candidate.revision);
  assert.deepEqual(effects(f), []);
});
