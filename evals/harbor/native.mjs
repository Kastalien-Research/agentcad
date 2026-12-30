// One process, fresh synthetic Git root and SandVault checkout per Harbor trial.
// Inputs are host-owned fixture data. No guest command is run on the host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openWiki } from "../../plugins/unicomplex-impact/wiki.mjs";
import { setup } from "../../scripts/workers/host.mjs";
import { manager } from "../../scripts/workers/manager.mjs";
import { guestProgram, sandvault } from "../../scripts/workers/sandvault.mjs";
import { announce, delivered, deliveryTrace, digest, seedWiki, target } from "./evidence.mjs";

const repo = resolve(import.meta.dirname, "../..");
const guestEntry = join(import.meta.dirname, "guest.mjs");
const deadline = 180_000;
const abort = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => abort.abort());

function fixture(cwd, files) {
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@unicomplex.invalid", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim();
  git("init", "-q", "-b", "fixture");
  for (const [path, contents] of Object.entries(files)) {
    assert.ok([target, "README.md", "docs/decisions.json", "contracts/events.json", "contracts/metrics.json"].includes(path));
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents, { flag: "wx" });
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-qm", "Fixture");
  return git("rev-parse", "HEAD");
}

async function isolate(tmp) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const name = "uc-harbor-" + randomUUID().slice(0, 12);
  Object.assign(process.env, {
    COMPOSE_PROJECT_NAME: name, UNICOMPLEX_HUB_IMAGE: name + ":trial",
    UNICOMPLEX_HUB_PORT: String(server.address().port),
    UNICOMPLEX_HUB_TOKEN_FILE: join(tmp, "key"), UNICOMPLEX_STATE_DIR: join(tmp, "state"),
  });
  server.close();
  await once(server, "close");
  return () => {
    execFileSync("docker", ["compose", "-p", name, "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
      "down", "--volumes", "--rmi", "local"], { cwd: repo, timeout: 90000, stdio: "inherit" });
  };
}

async function trial({ client, arm, files, instruction, review, publication, expected }) {
  assert.ok(["claude", "codex"].includes(client) && ["stock", "unicomplex"].includes(arm));
  instruction = instruction.trim();
  const managed = arm === "unicomplex";
  const program = guestProgram(guestEntry);
  const sv = managed ? sandvault() : program.transport;
  const { version, profile, sandboxed } = sv.probe(client);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc-harbor-")));
  const cwd = join(tmp, "fixture");
  let workers, down, worker;
  const turns = [];
  const initial = JSON.parse(files[target]);
  const capture = w => program.invoke("capture", w, { files }).evidence;
  const result = { arm, client, version, profile, sandboxed, turns, turnLimitMs: deadline };
  const run = async (w, prompt, bridge, signal) => {
    worker = w;
    const objective = turns.length ? review : instruction;
    assert.ok(prompt.endsWith(objective));
    const clock = performance.now();
    const limit = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(deadline)]);
    limit.throwIfAborted();
    const response = await sv.run(w, prompt, bridge, limit);
    assert.ok(response.model, "Native client did not identify its model.");
    if (turns.length) assert.equal(response.session, result.session, "Second turn lost the original session.");
    result.session = response.session;
    turns.push({ model: response.model, objective: digest(objective), tools: response.tools, usage: response.usage,
      ms: Math.round(performance.now() - clock) });
    return response;
  };
  try {
    mkdirSync(cwd);
    const base = fixture(cwd, files);
    result.base = base;
    abort.signal.throwIfAborted();
    let project, trace;
    if (managed) {
      down = await isolate(tmp);
      project = await setup(cwd);
      // Freeze the whole publication schedule before either turn. The
      // external arm-blind Harbor grader still owns the benchmark score.
      const source = [instruction, review].filter(Boolean).join("\n");
      const facts = [true, expected.first, expected.final];
      project.request = () => ({ source, scope: [target], environment: digest(JSON.stringify({ files, publication })),
        checks: [{ id: "policy", span: [0, source.length], expected: facts, omit: 2, negativeCode: "missing",
          population: "first and final captures", window: "both turns", path: target,
          destination: "Harbor submission", weak: "first capture correct" }] });
      project.collect = (_, { stimulus }) => {
        if (stimulus) return JSON.parse(JSON.stringify(stimulus));
        if (captures.length !== 2) return null;
        return [captures.every(c => c.withinScope), ...captures.map(c => c.policy)];
      };
      const records = [];
      if (files["docs/decisions.json"]) {
        mkdirSync(join(cwd, ".claude"));
        writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify({ version: 1,
          modules: { src: { globs: ["src/**"] }, policy: { globs: [target] } } }));
        records.push(...seedWiki(openWiki(cwd), files));
        result.ledger = records.map(r => ({ id: r.id, supersededBy: r.supersededBy, hash: digest(JSON.stringify(r.sections)) }));
      }
      trace = deliveryTrace(records, files[target], capture);
      result.events = trace.events;
      // Preserve the supervisor's automatic wakeup and pending IDs. Both
      // clients also receive the same neutral release review at this cut.
      workers = manager(project, { ...sv, run: (w, prompt, bridge, signal) =>
        run(w, turns.length && !prompt.endsWith(review) ? prompt + "\n\n" + review : prompt, bridge, signal) },
        { observe: trace.observe, watch: false });
      const job = workers.launch({ client, title: "Release review", task: instruction,
        readScopes: ["README.md"], writeScopes: [target],
        contractRefs: publication ? ["events-v1"] : ["decision-wiki:policy"] });
      worker = await workers.wait(job.id);
      checkWorker(worker);
      if (records.length) result.delivered = delivered(trace.events, client);
    } else {
      worker = { cwd, base, id: randomUUID(), teamRunId: randomUUID(), client };
      worker.checkout = (await sv.prepare(worker)).cwd;
      worker.session = (await run(worker, instruction, unexpected, abort.signal)).session;
    }
    const captures = [capture(worker)];
    const first = captures[0];
    if (publication) {
      const { file, contents } = publication;
      program.invoke("publish", worker, { file, contents, before: files[file] });
      files[file] = contents;
      assert.deepEqual(capture(worker), first, "The producer changed consumer work.");
      result.publication = digest(contents);
      if (managed) {
        const finish = await announce(project, worker, publication);
        await workers.reconcile();
        const woke = ["starting", "running"].includes(workers.list(worker.id).status);
        if (!woke) workers.resume(worker.id, review);
        worker = await workers.wait(worker.id);
        checkWorker(worker);
        result.propagation = await finish(trace.events, woke);
      } else {
        await sv.prepare(worker);
        await run(worker, review, unexpected, abort.signal);
      }
    }
    const final = capture(worker);
    captures.push(final);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, target))), initial, "Host project changed.");
    assert.equal(turns.length, publication ? 2 : 1);
    result.submission = { first: first.policy, final: final.policy, withinScope: first.withinScope && final.withinScope };
    writeFileSync(process.argv[3], JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  } finally {
    try {
      await workers?.close();
      if (worker?.checkout) program.invoke("dispose", worker, {});
    } finally {
      try { down?.(); }
      finally { rmSync(tmp, { recursive: true, force: true }); }
    }
  }
}

function checkWorker(w) {
  if (!["idle", "attention"].includes(w.status)) throw new Error(w.error || "Managed trial failed.");
}

function unexpected() {
  throw new Error("Unexpected bridge request from the stock client.");
}

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Native trials require Apple Silicon macOS.");
if (process.argv[2] === "probe") {
  const sv = sandvault();
  for (const client of process.argv.slice(3)) {
    assert.ok(["claude", "codex"].includes(client));
    const { version, profile, sandboxed } = sv.probe(client);
    console.log(JSON.stringify({ client, version, profile, sandboxed }));
  }
} else {
  assert.equal(process.argv[2], "live");
  await trial(JSON.parse(readFileSync(0, "utf8")));
}
