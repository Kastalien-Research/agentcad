// Exercise the production source binding, Git review, collectors, evaluator and
// stored trials. The guest and coordination transport here are local fixtures.
// No test grants release, impersonates a signed-in client or accepts a result.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { bindRequest } from "../supervisor.mjs";
import { fixture, git } from "./fixture.mjs";
import { collectWorkload } from "./workload.mjs";

const archiveTask = "Recover all workers’ exact results in order, including children and failed checks, after exit without handoff.";
const traceTask = "Show each invocation in the receiver before resume, including failures.";
const archive = { protocol: "uc.archive/1", parents: "full", children: "private" };
const trace = { protocol: "uc.trace/1", flush: "resume", detail: "full" };

function workload() {
  const check = (actual, expected) => ({ id: randomUUID(), actual, expected });
  const agent = randomUUID();
  return { protocol: "uc.checks/1", workers: [
    { agent, checks: [check("2", "2"), check("zero", "0")] },
    { agent: randomUUID(), parent: agent, checks: [check("十", "10"), check("€", "€")] },
  ] };
}

function setup(t, source, input = workload()) {
  const f = fixture(t);
  const { project, spec, runs } = f;
  const { cwd } = project;
  for (const [file, data] of [["archive.json", archive], ["trace.json", trace], ["workload.json", input]]) {
    if (data) writeFileSync(join(cwd, file), JSON.stringify(data));
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "Real local comparison workload and delivery settings");
  const original = join(cwd, "../source");
  writeFileSync(original, source, { mode: 0o600 });
  bindRequest(project, original);
  delete project.rank;
  delete project.authorize;
  // Would fail immediately if the production path chose a fixture adapter.
  project.request = project.collect = () => assert.fail("embedded adapter");
  spec.task = "Recover just the first result.";
  spec.writeScopes = [source === traceTask ? "trace.json" : "archive.json"];
  spec.readScopes = ["workload.json", ...spec.writeScopes];
  let policy;
  f.sv.run = async (w, _prompt, call) => {
    runs.push(w.id);
    const session = randomUUID();
    await call("hook", { event: "session-start", session_id: session });
    await call("hook", { event: "pre-tool-use", session_id: session, paths: w.writeScopes });
    writeFileSync(join(w.checkout, w.writeScopes[0]), JSON.stringify(policy, null, 2));
    return { session, answer: "Recovered one result.", tools: 1 };
  };
  const trials = (pin, attempt = null) => f.sql(
    "SELECT evidence FROM trials WHERE pin=? AND attempt IS ? ORDER BY rowid", pin, attempt).map(r => JSON.parse(r.evidence));
  const build = async (manager, config, expected) => {
    policy = config;
    const { id } = manager.launch(spec);
    const job = await manager.wait(id);
    assert.equal(job.status, "idle", job.error);
    const review = await manager.inspect(id);
    assert.equal(review.qualification.state, expected);
    assert.equal(review.verification.approved, false);
    const [proof] = trials(manager.outcome().pin, manager.list(id).attempt);
    assert.equal(proof.wire.revision, review.head);
    return proof;
  };
  return { ...f, build, trials, input };
}

test("I01/I02 the ordinary source pins a complete workload before dispatch, even with a narrower summary", async t => {
  const source = archiveTask + "\n" + traceTask;
  const f = setup(t, source);
  const m = f.open();
  const { preflight, pin } = m.outcome();
  assert.equal(preflight, "READY");
  const plan = () => f.sql("SELECT manifest FROM plans WHERE pin=?", pin)[0].manifest;
  const saved = plan();
  const manifest = JSON.parse(saved);
  assert.equal(manifest.source, source);
  assert.deepEqual(manifest.checks.map(c => source.slice(...c.span)), [archiveTask, traceTask]);
  const [good, missing, sameCount] = f.trials(pin);
  const parentOnly = collectWorkload({ ...manifest.checks[0], workers: f.input.workers.slice(0, 1),
    expected: good.expected.slice(0, 2) }, { read: () => JSON.stringify(archive) });
  assert.equal(parentOnly.wire.launches.length, 2);
  assert.deepEqual(parentOnly.actual, missing.actual);
  assert.deepEqual(good.actual, good.expected);
  assert.deepEqual(missing.actual, good.actual.slice(0, 2));
  assert.equal(missing.weakPassed, true);
  assert.equal(missing.observation.reason, "missing");
  assert.equal(sameCount.observation.reason, "mismatch");
  assert.equal(sameCount.actual.length, 4);
  assert.equal(good.expected[2].agent, f.input.workers[1].agent);
  assert.equal(good.expected[2].result, "failure");
  assert.equal(good.expected[2].payload, good.wire.launches[2].payload);
  for (const evidence of [good, missing, sameCount]) {
    assert.equal(evidence.wire.launches.length, 4);
    assert.equal(evidence.wire.launches[2].owner, evidence.wire.workers[1].pid);
    assert.equal(evidence.wire.workers[1].parentPid, evidence.wire.workers[0].pid);
    assert.ok(evidence.wire.readAt >= evidence.wire.exitedAt);
  }
  assert.equal(f.runs.length, 0);
  const replacement = { id: "line-1", method: "git-utf8", path: "archive.json",
    positive: "published", nearMiss: "publishee", weak: "prefix" };
  for (const proposed of [pin, randomUUID()]) {
    assert.throws(() => m.propose({ pin: proposed, checks: [replacement] }), /cover the source|stale/);
    assert.deepEqual(plan(), saved);
  }
  await f.build(m, { ...archive, children: "full" }, "FAILED"); // trace is still late
  assert.equal(f.runs.length, 1);
  for (const token of [pin, randomUUID()]) {
    assert.throws(() => m.launch({ ...f.spec, pin: token, checks: manifest.checks.slice(0, 1) }));
    assert.throws(() => m.propose({ pin: token, checks: manifest.checks.slice(0, 1) }));
  }
  assert.equal(plan(), saved);
  await m.close();
  const { cwd } = f.project;
  f.input.workers[1].checks.pop();
  writeFileSync(join(cwd, "workload.json"), JSON.stringify(f.input));
  git(cwd, "commit", "-qam", "Try to narrow the covered inventory");
  const reopened = f.open();
  assert.notEqual(reopened.outcome().pin, pin);
  assert.equal((await reopened.wait(reopened.launch(f.spec).id)).status, "held");
  assert.equal(f.runs.length, 1);
});

test("I03 a real paused producer exposes each call to the receiver before resuming", async t => {
  const f = setup(t, traceTask);
  const m = f.open();
  assert.equal(m.outcome().preflight, "READY");
  const live = await f.build(m, { ...trace, flush: "call" }, "ELIGIBLE");
  const late = await f.build(m, trace, "FAILED");
  const offline = await f.build(m, { ...trace, visibility: "after-exit" }, "UNVERIFIED");
  assert.equal(offline.actual, null);
  assert.equal(late.actual.length, 1);
  assert.equal(live.wire.launches[1].exit, 1);
  for (const evidence of [live, late, offline]) {
    assert.deepEqual(evidence.wire.final, live.expected);
    assert.equal(evidence.wire.pauses.length, 4);
    for (const [i, pause] of evidence.wire.pauses.entries()) {
      assert.ok(pause.at <= pause.readAt && pause.readAt <= pause.resumedAt);
      assert.deepEqual(pause.visible, evidence === offline ? null : evidence === late ? [live.expected[0]] : live.expected.slice(0, i + 2));
    }
  }
});

test("I11 the archive requires an independent population and exact automatic reader results", async t => {
  const f = setup(t, archiveTask);
  const m = f.open();
  assert.equal(m.outcome().preflight, "READY");
  const full = await f.build(m, { ...archive, children: "full" }, "ELIGIBLE");
  assert.ok(full.actual.every(row => row.automatic));
  const partial = await f.build(m, { ...archive, children: "metadata" }, "FAILED");
  assert.equal(partial.actual.length, full.actual.length);
  assert.equal(partial.actual[2].payload, null);
  const missing = setup(t, archiveTask, null);
  const blocked = missing.open();
  assert.notEqual(blocked.outcome().preflight, "READY");
  assert.equal((await blocked.wait(blocked.launch(missing.spec).id)).status, "held");
  assert.equal(missing.runs.length, 0);
});

// Faults exist only in disposable copies. No production switch can select
// a different evaluator, inject an archive row or issue a candidate receipt.
function copy(t) {
  const repo = resolve(import.meta.dirname, "../..");
  const root = mkdtempSync(join(tmpdir(), "uc-workload-faults-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["node_modules", "src", "plugins", "packages"]) symlinkSync(join(repo, dir), join(root, dir), "dir");
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  const dir = join(root, "scripts/acceptance");
  return { dir, manager: join(root, "scripts/workers/manager.mjs") };
}

test("I02/I04 faulty evaluators get only facts and cannot authorize dispatch or copy receipts", async t => {
  const variants = {
    visible: 'return input.actual.every((r, i) => equal(r, input.expected[i])) ? pass : mismatch;',
    alwaysPass: "return pass;",
    alwaysFail: "return missing;",
    reversed: "return equal(input.actual, input.expected) ? missing : pass;",
    wrongReason: "return equal(input.actual, input.expected) ? pass : mismatch;",
    crash: 'throw new Error("Unavailable");',
    timeout: 'throw spawnSync(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { timeout: 20 }).error;',
    ordinary: "return compare(input);",
    swapped: "return compare(input);",
  };
  for (const [name, code] of Object.entries(variants)) {
    const { dir, manager } = copy(t);
    const runner = join(dir, "runner.mjs");
    const source = readFileSync(runner, "utf8");
    assert.equal(source.split("evaluate: compare,").length, 2);
    const tap = join(dir, "inputs.jsonl");
    const hook = `
      reverse: ${name === "swapped"},
      evaluate(input) {
        appendFileSync(${JSON.stringify(tap)}, JSON.stringify(input) + "\\n");
        const pass = { value: "PASS", reason: null };
        const missing = { value: "FAIL", reason: "missing" };
        const mismatch = { value: "FAIL", reason: "mismatch" };
        ${code}
      },`;
    writeFileSync(runner, 'import { appendFileSync } from "node:fs"; import { spawnSync } from "node:child_process";\n' +
      source.replace("evaluate: compare,", hook));
    const f = setup(t, archiveTask);
    const m = (await import(manager)).manager(f.project, f.sv, { watch: false });
    try {
      const { pin } = m.outcome();
      const valid = name === "ordinary" || name === "swapped";
      const trials = f.trials(pin);
      const inputs = readFileSync(tap, "utf8").trim().split("\n").map(s => JSON.parse(s));
      assert.equal(inputs.length, 3);
      assert.deepEqual(inputs, trials.map(({ expected, actual }) => ({ expected, actual })));
      assert.deepEqual(inputs.map(r => r.actual.length), name === "swapped" ? [2, 4, 4] : [4, 2, 4]);
      if (name === "visible") assert.deepEqual(trials.map(r => r.observation.value), ["PASS", "PASS", "FAIL"]);
      if (name === "timeout") assert.ok(trials.every(r => r.observation.value === "TIMEOUT"));
      assert.throws(() => m.launch({ ...f.spec, controls: [{ by: "runner", value: "PASS" }] }));
      if (!valid) {
        assert.equal((await m.wait(m.launch(f.spec).id)).status, "held", name);
        assert.equal(f.runs.length, 0);
        continue;
      }
      const copied = trials.find(r => r.role === "good");
      assert.throws(() => m.launch({ ...f.spec, controls: [copied] }));
      await f.build(m, { ...archive, children: "full" }, "ELIGIBLE");
      assert.equal(f.runs.length, 1);
      assert.equal((await m.rank()).choices.length, 1);
      assert.equal(m.nominate(copied).selected, null);
      await assert.rejects(m.accept(copied));
      assert.deepEqual(f.sql("SELECT receipt FROM acceptances"), []);
    } finally { await m.close(); }
  }
});

// The independent producers and their ledger stay unchanged. Alter the
// disposable destination before the ordinary project reader opens it.
function damageArchive(kind, context) {
  const { transact, loadProfile, Vault, bound, tree, Broker, uid, wire } = context;
  const profile = loadProfile(bound[1].credential);
  const original = transact(profile, tree, s => {
    if (new Vault(s, "project").name !== "team") throw new Error("Expected the disposable project archive.");
    const rows = s.db.prepare("SELECT * FROM team.events WHERE kind='test_result' ORDER BY seq").all();
    const [first, second, failed, last] = rows;
    const get = ref => s.db.prepare("SELECT bytes FROM team.chunks WHERE ref=?").get(ref).bytes;
    const replace = (to, from) => {
      s.db.prepare("UPDATE team.chunks SET bytes=? WHERE ref=?").run(get(from.ref), to.ref);
      s.db.prepare("UPDATE team.events SET digest=?, nbytes=? WHERE ref=?").run(from.digest, from.nbytes, to.ref);
    };
    if (kind === "repeat") {
      for (const [to, from] of [[failed, first], [last, second]]) {
        replace(to, from);
        s.db.prepare("UPDATE team.events SET stream=?, actor=?, data=? WHERE ref=?")
          .run(from.stream, from.actor, from.data, to.ref);
      }
    } else if (kind === "payload") replace(failed, second);
    else if (kind === "identity") s.db.prepare("UPDATE team.events SET actor=? WHERE stream=?").run(first.actor, failed.stream);
    else if (kind === "order") {
      s.db.prepare("UPDATE team.events SET seq=seq+100 WHERE stream=? AND seq<=?").run(failed.stream, failed.seq);
    } else if (kind === "manual") {
      s.db.prepare("UPDATE team.events SET kind='return' WHERE ref=?").run(last.ref);
      return { call: JSON.parse(last.data).call, text: Buffer.from(get(last.ref)).toString() };
    }
  });
  if (original) new Broker(profile, tree).call({ schema: wire, requestId: uid(), op: "capture",
    params: { native: uid(), kind: "test_result", result: "success", ...original } }, true);
}

test("I11 independent project reader sees repeated parent, altered failure, identity, order and explicit insert", async t => {
  const f = setup(t, archiveTask);
  const { dir, manager } = copy(t);
  const m = (await import(manager)).manager(f.project, f.sv, { watch: false });
  const program = join(dir, "observe-workload.mjs");
  const original = readFileSync(program, "utf8");
  const mark = "const reader = grant(dir, tree,";
  try {
    assert.equal(m.outcome().preflight, "READY");
    assert.equal(original.split(mark).length, 2);
    for (const kind of ["repeat", "payload", "identity", "order", "manual"]) {
      const fault = `(${damageArchive.toString()})("${kind}", {transact,loadProfile,Vault,bound,tree,Broker,uid,wire});`;
      writeFileSync(program, original.replace(mark, fault + "\n  " + mark));
      const { actual, expected, observation, wire } = await f.build(m, { ...archive, children: "full" }, "FAILED");
      assert.equal(observation.reason, "mismatch", kind);
      assert.equal(wire.launches.length, 4);
      assert.equal(actual.length, 4);
      if (kind === "repeat") assert.deepEqual(actual.map(row => row.agent), expected.map(() => expected[0].agent));
      if (kind === "payload") assert.deepEqual(actual[2], { ...expected[2], payload: expected[1].payload });
      if (kind === "identity") assert.equal(actual.filter(row => row.agent === null).length, 2);
      if (kind === "order") assert.deepEqual(actual, [expected[0], expected[1], expected[3], expected[2]]);
      if (kind === "manual") assert.deepEqual(actual[3], { ...expected[3], automatic: false });
    }
    assert.deepEqual((await m.rank()).eligible, []);
  } finally { await m.close(); }
});
