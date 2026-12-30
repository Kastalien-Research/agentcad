// Code diagnostics. This never starts a vault, signs a review or admits
// an application in place of the managed supervisor.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { appliedProgramBase } from "../../plugins/unicomplex-impact/accepted.mjs";
import { bindRequest } from "../supervisor.mjs";
import * as application from "../enforcement/application.mjs";
import * as observation from "./program.mjs";
import { measurementPlan } from "../enforcement/decide.mjs";
import { snapshot } from "../enforcement/snapshot.mjs";
import { digest } from "./files.mjs";
import { programInput } from "./program.mjs";
import { proposal, replacesProgram, requestAt, resolveProposal } from "./proposals.mjs";
import { runner } from "./runner.mjs";

const source = "Fix the crash when the config file is missing";
const path = "report.mjs";
const read = 'import { readFileSync } from "node:fs";\n';
const baseCode = read + 'console.log(JSON.parse(readFileSync("config.json")).mode);\n';
const reference = read + 'import { existsSync } from "node:fs";\n' +
  'console.log(existsSync("config.json") ? JSON.parse(readFileSync("config.json")).mode : "normal");\n';
const wrong = reference.replace('"normal"', '"debug"');
const check = {
  id: "line-1", method: "program", argv: ["node", path], scope: [path], absent: ["config.json"],
  weak: "nonempty-stdout", expected: "normal\n", nearMissOutput: "debug\n",
  positive: [{ path, text: reference }], nearMiss: [{ path, text: wrong }],
};

function setup(t, text = source) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "uc-program-")));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const cwd = join(state, "repo"), request = join(state, "request.txt");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", "--template=");
  writeFileSync(join(cwd, path), baseCode);
  writeFileSync(join(cwd, "config.json"), '{"mode":"custom"}');
  git("add", "-A");
  git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", "Before");
  const base = git("rev-parse", "HEAD");
  writeFileSync(request, text, { mode: 0o600 });
  const project = { state, cwd, workspaceId: "local", teamRunId: "local", managed: true };
  bindRequest(project, request);
  return { project, base, cwd, state, git };
}

test("the missing config case has a real clean near miss and a crashing baseline", t => {
  const { state } = setup(t);
  const cwd = join(state, "example");
  mkdirSync(cwd);
  const run = () => execFileSync(process.execPath, [path], { cwd, encoding: "utf8", timeout: 3000,
    stdio: ["ignore", "pipe", "pipe"], env: {} });
  // Only these fixed, checked-in examples run here. Never evaluate input
  // from a proposal, worker, repository or service in a host process.
  writeFileSync(join(cwd, path), baseCode);
  assert.throws(run, /ENOENT/);
  writeFileSync(join(cwd, path), reference);
  assert.equal(run(), "normal\n");
  writeFileSync(join(cwd, path), wrong);
  assert.equal(run(), "debug\n");
});

test("ordinary proposal reaches the runner, identifies missing verification and stays repairable", async t => {
  const { project, state } = setup(t);
  const gate = runner(project, new Map());
  t.after(() => gate.close());
  const first = gate.outcome();
  assert.equal(first.preflight, "HOLD");
  const held = gate.propose({ pin: first.pin, checks: [check] });
  assert.notEqual(held.pin, first.pin);
  assert.equal(held.preflight, "HOLD");
  assert.equal(held.gaps[0].text, source);
  assert.match(held.gaps[0].reason, /verifier/i);
  assert.deepEqual(held.writeScopes, []);
  const repair = gate.propose({ pin: held.pin, checks: [{ ...check, weak: "exit-zero" }] });
  assert.notEqual(repair.pin, held.pin);
  assert.throws(() => gate.propose({ pin: held.pin, checks: [check] }));
  assert.deepEqual((await gate.rank()).eligible, []);
  const db = new DatabaseSync(join(state, "acceptance.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT * FROM acceptances").all(), []);
  assert.equal(JSON.parse(db.prepare("SELECT manifest FROM plans WHERE pin=?").get(repair.pin).manifest)
    .checks[0].weak, "exit-zero");
});

test("host and verifier independently compile the same checks from the original base", t => {
  const { base, cwd, state, git } = setup(t);
  const controls = [check, { ...check, absent: [], expected: "custom\n", nearMissOutput: "normal\n",
    nearMiss: [{ path, text: reference.replace('JSON.parse(readFileSync("config.json")).mode', '"normal"') }] }];
  const changes = proposal.shape.checks.parse(controls);
  const manifest = resolveProposal(cwd, requestAt(cwd, source, base), changes);
  assert.deepEqual(manifest.checks.map(c => c.id), ["line-1", "line-1.2"]);
  assert.deepEqual(manifest.scope, [path]);
  const plan = measurementPlan.parse(JSON.parse(JSON.stringify({ manifestId: digest(manifest), checks: changes })));
  const [first, second] = manifest.checks;
  const input = (c, role) => programInput(cwd, base, c, role);
  const positive = input(first, "good"), negative = input(first, "bad");
  assert.deepEqual(Object.keys(positive).sort(), ["args", "files"]);
  assert.deepEqual(positive.args, check.argv);
  assert.deepEqual(positive.files.map(f => f.name), [path]);
  assert.deepEqual(negative.files.map(f => f.name), [path]);
  assert.equal(Buffer.from(positive.files[0].data, "base64").toString(), reference);
  assert.equal(Buffer.from(negative.files[0].data, "base64").toString(), wrong);
  assert.equal(Buffer.from(input(first, null).files[0].data, "base64").toString(), baseCode);
  assert.equal(input(second, "good").files.length, 2);
  assert.equal(input(second, null).files.length, 2);
  writeFileSync(join(cwd, path), reference);
  git("add", path);
  const tree = git("write-tree");
  snapshot({ base, state, repository: join(cwd, ".git") }, { base, tree,
    files: [{ path, mode: "100644", data: Buffer.from(reference).toString("base64") }] }, [path], ({ dir }) => {
    const rebuilt = resolveProposal(dir, requestAt(dir, source, base), plan.checks);
    assert.equal(digest(rebuilt), plan.manifestId);
    assert.deepEqual(programInput(dir, base, rebuilt.checks[0], "good"), positive);
    assert.deepEqual(programInput(dir, base, rebuilt.checks[0], "bad"), negative);
    assert.deepEqual(programInput(dir, tree, rebuilt.checks[0], null), positive);
    assert.deepEqual(programInput(dir, tree, rebuilt.checks[1], null), input(second, "good"));
  });
});

test("proposal changes rotate the pin and unsupported or subjective clauses remain visible", t => {
  const subject = "Make the settings page easier to read";
  const { project } = setup(t, subject);
  const gate = runner(project, new Map());
  t.after(() => gate.close());
  assert.equal(gate.outcome().gaps[0].text, subject);
  assert.match(gate.outcome().gaps[0].reason, /independent observation/);
  for (const patch of [{}, { expected: "other\n" }, { positive: [{ path, text: reference + "\n" }] },
    { argv: [...check.argv, "--json"] }]) {
    const pin = gate.pin;
    const next = gate.propose({ pin, checks: [{ ...check, ...patch }] });
    assert.notEqual(next.pin, pin);
    assert.equal(next.preflight, "HOLD");
    assert.equal(next.gaps[0].text, subject);
    assert.equal(next.coverage.state, "held");
  }
  for (const patch of [{ id: "line-2" }, { nearMissOutput: check.expected }, { nearMiss: check.positive },
    { absent: [path] }, { scope: ["outside"] }, { positive: [{ path: "../outside", text: "x" }] },
    { argv: ["node", "-e", "debug"] }, { passed: true }, { signed: "{}" }, { method: "builtin" }]) {
    const pin = gate.pin;
    assert.throws(() => gate.propose({ pin, checks: [{ ...check, ...patch }] }));
    assert.equal(gate.pin, pin);
  }
});

test("an ordinary observation cannot erase or replace another mandatory check", t => {
  const request = 'Write label exactly "OK"\n' + source + '\nDelete "config.json"';
  const { cwd, base } = setup(t, request);
  const initial = requestAt(cwd, request, base);
  const items = [{ id: "line-1", method: "builtin" }, { ...check, id: "line-2" },
    { id: "line-3", method: "builtin" }];
  const compile = values => resolveProposal(cwd, initial, proposal.shape.checks.parse(values));
  const resolved = compile(items);
  assert.deepEqual(resolved.checks.map(c => c.method), ["git-utf8", "program", "git-delete"]);
  assert.deepEqual(resolved.scope, ["label", path, "config.json"]);
  for (let i = 0; i < items.length; ++i) assert.throws(() => compile(items.filter((_, index) => index !== i)));
  assert.throws(() => compile([check, ...items.slice(1)]));
  assert.throws(() => compile([...items.slice(0, 2), { ...check, id: "line-3" }]));
});

const invalidRequest = "When the config is not JSON, exit 2 and name the file on stderr.";
const invalidCode = read + 'if (process.argv[2] !== "--json") process.exit(1);\n' +
  'try { JSON.parse(readFileSync("config.json", "utf8")); } catch { ' +
  'console.error("Invalid config.json"); process.exitCode = 2; }';
const incompleteCode = invalidCode.replace("Invalid config.json", "Invalid input");
const malformed = {
  ...check, absent: [], inputs: [{ path: "config.json", text: "{" }], argv: ["node", path, "--json"],
  positive: [{ path, text: invalidCode }], nearMiss: [{ path, text: incompleteCode }],
  expectedExit: 2, expected: "", nearMissOutput: "", weak: "exit-code",
  expectedStderr: "Invalid config.json\n", nearMissStderr: "Invalid input\n",
};

test("bare program approval permits appended application flags and preserves fixed invocations", () => {
  const allowed = application.approvedInvocation;
  const bare = ["node", path];
  assert.equal(allowed(bare, malformed.argv), true);
  assert.equal(allowed(["./report"], ["./report", "--json"]), true);
  for (const bad of [["node", "--eval", path], ["node", "other.mjs"], ["python3", path], ["node"],
    ["node", path, "a b"], ["node", path, "../host"], ["node", path, "a;exit"]]) {
    assert.equal(allowed(bare, bad), false);
  }
  assert.equal(allowed(malformed.argv, [...malformed.argv, "--verbose"]), false);
  assert.equal(allowed(malformed.argv, bare), false);
  const other = ["node", "independent.mjs"];
  const policy = { applications: [bare, other] };
  assert.deepEqual(application.additionalApplications(policy, { checks: [malformed] }), [other]);
  assert.deepEqual(application.additionalApplications(policy, {}), [bare, other]);
});

test("malformed JSON is a frozen input for every run and never replaces a candidate program", t => {
  const { cwd, base, git } = setup(t);
  const compile = change => resolveProposal(cwd, requestAt(cwd, invalidRequest, base),
    proposal.shape.checks.parse([{ ...malformed, ...change }])).checks[0];
  const rule = compile({});
  for (const role of ["good", "bad", null]) {
    const { files, args } = programInput(cwd, base, rule, role);
    const config = files.find(f => f.name === "config.json");
    assert.equal(config.mode, 0o400);
    assert.equal(Buffer.from(config.data, "base64").toString(), "{");
    assert.deepEqual(args, malformed.argv);
  }
  assert.equal(git("show", "HEAD:config.json"), '{"mode":"custom"}');
  const mixed = requestAt(cwd, invalidRequest + '\nWrite config.json exactly "custom"', base);
  assert.throws(() => resolveProposal(cwd, mixed, proposal.shape.checks.parse([
    malformed, { id: "line-2", method: "builtin" },
  ])), /fixed input conflicts/);
  for (const change of [{ absent: ["config.json"] }, { expectedExit: -1 }, { expectedExit: 256 },
    { expectedExit: 1.5 }, { weak: "exit-zero" }, { inputs: [{ path, text: "replace the application" }] },
    { inputs: [{ path: "REPORT.MJS", text: "case alias" }] }, { inputs: [{ path: "../config", text: "{}" }] },
    { inputs: [...malformed.inputs, ...malformed.inputs] }, { nearMissStderr: undefined },
    { expectedStderr: "Invalid input\n" }]) assert.throws(() => compile(change));
});

test("actual exit code and stderr distinguish an intended error from a crash, signal or timeout", t => {
  const { cwd, base } = setup(t);
  const rule = resolveProposal(cwd, requestAt(cwd, invalidRequest, base), proposal.shape.checks.parse([malformed])).checks[0];
  const run = code => {
    writeFileSync(join(cwd, path), code);
    return spawnSync(process.execPath, [path, "--json"], { cwd, env: {}, timeout: 800, killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"] });
  };
  const output = result => observation.programOutput(rule, result);
  writeFileSync(join(cwd, "config.json"), "{");
  const good = run(invalidCode);
  const bad = run(incompleteCode);
  assert.deepEqual(output(good), rule.expected);
  assert.deepEqual(output(bad), rule.negative);
  assert.notDeepEqual(output(good), output(bad));
  const crash = run('import { readFileSync } from "node:fs"; JSON.parse(readFileSync("config.json", "utf8"));');
  assert.equal(crash.status, 1);
  assert.throws(() => output(crash), /exit/i);
  assert.throws(() => output(run('process.kill(process.pid, "SIGTERM")')), /signal/i);
  assert.throws(() => output(run('setTimeout(() => {}, 4000)')), { code: "ETIMEDOUT" });
});

test("an empty project admits example files without inventing candidate files or packages", t => {
  const { cwd, git } = setup(t);
  git("rm", "-q", path, "config.json");
  git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", "Empty project");
  const base = git("rev-parse", "HEAD");
  const policy = { repository: cwd, base };
  const manifest = resolveProposal(cwd, requestAt(cwd, source, base), [check]);
  const [rule] = manifest.checks;
  for (const [role, text] of [["good", reference], ["bad", wrong]]) {
    const { files } = programInput(cwd, base, rule, role, policy);
    assert.deepEqual(files, [{ name: path, mode: 0o600, data: Buffer.from(text).toString("base64") }]);
  }
  assert.deepEqual(programInput(cwd, base, rule, null, policy).files, []);
  assert.throws(() => programInput(cwd, "f".repeat(40), rule, null));
});

test("a new direct command receives execute permission only in its two controlled examples", t => {
  const { cwd, state, base, git } = setup(t);
  const name = "greet.mjs";
  const greeting = "Running ./greet.mjs prints hello";
  const yes = '#!/usr/bin/env node\nconsole.log("hello");\n';
  const no = yes.replace("hello", "jello");
  const example = text => [{ path: name, text }];
  const command = { ...check, argv: ["./" + name], scope: [name], absent: [], expected: "hello\n",
    nearMissOutput: "jello\n", positive: example(yes), nearMiss: example(no) };
  const [rule] = resolveProposal(cwd, requestAt(cwd, greeting, base), [command]).checks;
  for (const [role, text, output] of [["good", yes, "hello\n"], ["bad", no, "jello\n"]]) {
    const file = programInput(cwd, base, rule, role).files.find(f => f.name === name);
    assert.equal(file.mode, 0o700);
    assert.equal(Buffer.from(file.data, "base64").toString(), text);
    const dir = join(state, role);
    mkdirSync(dir);
    writeFileSync(join(dir, name), text, { mode: file.mode, flag: "wx" });
    assert.equal(execFileSync("./" + name, [], { cwd: dir, timeout: 3000,
      env: { PATH: process.env.PATH }, encoding: "utf8" }), output);
  }
  writeFileSync(join(cwd, name), yes, { mode: 0o600 });
  git("add", "--chmod=-x", name);
  const entryMode = () => programInput(cwd, git("write-tree"), rule, null).files.find(f => f.name === name).mode;
  assert.equal(entryMode(), 0o600);
  git("add", "--chmod=+x", name);
  assert.equal(entryMode(), 0o700);
});

test("applied program examples repeat the original contrast on only the matching direct child", t => {
  const { cwd, state, git } = setup(t);
  const source = 'Fix the default mode\nDelete "config.json"';
  const commit = (text, message) => {
    writeFileSync(join(cwd, path), text);
    git("add", path);
    git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const plan = base => resolveProposal(cwd, requestAt(cwd, source, base),
    [{ ...check, nearMiss: [] }, { id: "line-2", method: "builtin" }]);
  const parent = commit(wrong, "Clean but wrong");
  const original = plan(parent);
  git("rm", "-q", "config.json");
  const child = commit(reference, "Correct");
  const applied = plan(child);
  const run = base => ["good", "bad"].map(role => {
    const { files } = programInput(cwd, base, applied.checks[0], role);
    const text = Buffer.from(files.find(f => f.name === path).data, "base64").toString();
    assert.ok([reference, wrong].includes(text));
    writeFileSync(join(state, path), text);
    return execFileSync(process.execPath, [path], { cwd: state, env: {}, encoding: "utf8", timeout: 3000 });
  });
  assert.deepEqual(run(child), ["normal\n", "normal\n"]);
  const base = (prior = original, current = applied, head = child, id = digest(prior)) =>
    appliedProgramBase(cwd, prior, current, head, id);
  assert.equal(base(), parent);
  assert.deepEqual(run(base()), ["normal\n", "debug\n"]);
  const alone = revision => resolveProposal(cwd, requestAt(cwd, "Fix the default mode", revision),
    [{ ...check, nearMiss: [] }]);
  assert.equal(base(alone(parent), alone(child)), parent);
  const edited = alone(child);
  edited.proposal[0].expected = "changed\n";
  assert.equal(base(alone(parent), edited), undefined);
  assert.equal(base(original, applied, child, digest(applied)), undefined);
  assert.equal(base(original, { ...applied, absentDeletes: [] }), undefined);
  assert.equal(base(original, { ...applied, source: "New request" }), undefined);
  assert.equal(base(original, { ...applied, scope: ["other"] }), undefined);
  assert.equal(base(original, applied, parent), undefined);
  assert.equal(base({ ...original, base: git("rev-parse", "HEAD~2") }), undefined);
  const next = commit(wrong, "Later edit");
  assert.equal(base(), undefined);
  assert.equal(base(original, plan(next), next), undefined);
});

test("a rejected command can give way to an independently resolved HTTP observation without dropping another clause", t => {
  const text = 'GET /health returns 200\nWrite status exactly "healthy"';
  const { cwd, git, state } = setup(t, text);
  writeFileSync(join(cwd, "routes.json"), JSON.stringify({ protocol: "uc.http/1", routes: { "GET /health": 503 } }));
  git("add", "routes.json");
  git("-c", "user.name=Diagnostic", "-c", "user.email=local@example.invalid", "commit", "-qm", "Existing response table");
  const base = git("rev-parse", "HEAD");
  const source = requestAt(cwd, text, base);
  const other = { id: "line-2", method: "builtin" };
  const example = 'console.log(200);\n';
  const bad = resolveProposal(cwd, source, [{ ...check, expected: "200\n", nearMissOutput: "503\n",
    positive: [{ path, text: example }], nearMiss: [{ path, text: example + "\n" }] }, other]);
  for (const role of ["good", "bad"]) {
    const { files } = programInput(cwd, base, bad.checks[0], role);
    const code = Buffer.from(files.find(file => file.name === path).data, "base64").toString();
    assert.ok([example, example + "\n"].includes(code));
    writeFileSync(join(state, path), code);
    assert.equal(execFileSync(process.execPath, [path], { cwd: state, env: {}, encoding: "utf8", timeout: 3000 }), "200\n");
  }
  const http = { id: "line-1", method: "http-status", path: "routes.json", weak: "response", positive: "200", nearMiss: "503" };
  const fixed = resolveProposal(cwd, source, [http, other]);
  assert.deepEqual(fixed.checks[0].expected, ["GET /health", 200]);
  assert.throws(() => resolveProposal(cwd, source, [{ ...http, positive: "201" }, other]));
  assert.throws(() => resolveProposal(cwd, source, [http]));
  assert.ok(replacesProgram(bad, fixed));
  assert.ok(!replacesProgram(fixed, bad));
  assert.ok(!replacesProgram(bad, { ...fixed, checks: [fixed.checks[0]] }));
  assert.ok(!replacesProgram(bad, { ...fixed, base: git("rev-parse", "HEAD~1") }));
  assert.ok(!replacesProgram(bad, { ...fixed, source: "GET /health returns 200" }));
  const changed = structuredClone(fixed);
  changed.checks[1].expected.pop();
  assert.ok(!replacesProgram(bad, changed));
});
