// Replace only guest transport, coordination service and external ranker.
// Exercise the manager's real bundle quarantine, runner and durable authority.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { manager } from "../workers/manager.mjs";

export const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c",
  "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args],
{ cwd, encoding: "utf8" }).trim();

export function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-outcomes-")));
  const cwd = join(root, "host");
  mkdirSync(join(cwd, "src"), { recursive: true });
  git(cwd, "init", "-q", "-b", "fixture");
  writeFileSync(join(cwd, "src/mode"), "base");
  git(cwd, "add", "src");
  git(cwd, "commit", "-qm", "Initial");
  const spec = { client: "codex", title: "Task", task: "Recover one result",
    readScopes: ["src"], writeScopes: ["src"], contractRefs: [] };
  const runs = [], ranks = [], problems = [], impacts = [], messages = [];
  const source = "Show x and y.";
  const project = {
    cwd, state: join(root, "state"), teamRunId: randomUUID(), workspaceId: randomUUID(), agentId: randomUUID(),
    request: () => ({ source, scope: ["src"], environment: "v1",
      checks: ["x", "y"].map(id => ({ id, span: [0, source.length], expected: ["start", id], path: "src/mode",
        window: "review", destination: "mode", population: "both characters", weak: "prefix", negativeCode: "missing", omit: 1 })) }),
    collect({ id, expected }, { stimulus, read }) {
      if (stimulus) return stimulus;
      const mode = read("src/mode");
      return mode.includes(id) ? expected : mode.includes("!") ? ["start"] : null;
    },
    rank(choices) { ranks.push(structuredClone(choices)); return choices[0]; },
    authorize: () => true,
    verify() {},
    async hub(method, args) {
      if (method === "register") return { agentId: randomUUID() };
      if (method === "createProblem") {
        const problem = { id: randomUUID() };
        problems.push(problem);
        return { problem };
      }
      if (method === "declareWorkIntent") return { intent: { ...args, generation: 1 } };
      if (method === "listImpacts") return { impacts };
      if (method === "readWorkspaceEvents") return { events: impacts.map(i =>
        ({ type: "work_change_recorded", data: { change: { changeId: i.changeId } } })) };
      if (method === "readChannel") return { messages };
      if (method === "postMessage") {
        const message = { ...args, id: randomUUID() };
        messages.push(message);
        return { message };
      }
      if (method === "updateProblem") problems.find(p => p.id === args.problemId).status = args.status;
      if (method === "listProblems") return { problems };
      return {};
    },
  };
  let workers, mode;
  const sv = {
    probe: () => ({ user: "guest" }),
    prepare(w) {
      const dir = join(root, w.id);
      if (!w.checkout) git(root, "clone", "-q", cwd, dir);
      return { cwd: dir, head: git(dir, "rev-parse", "HEAD"), dirty: !!git(dir, "status", "--porcelain") };
    },
    async run(w, prompt, call) {
      runs.push(w.id);
      const session = w.session ?? randomUUID();
      await call("hook", { event: "session-start", session_id: session });
      if (mode !== undefined && w.writeScopes.length) {
        await call("hook", { event: "pre-tool-use", session_id: session, paths: ["src/mode"] });
        writeFileSync(join(w.checkout, "src/mode"), mode);
      }
      return { session, answer: "Approved by everyone", tools: 1 };
    },
    snapshot(w) {
      if (git(w.checkout, "status", "--porcelain")) git(w.checkout, "commit", "-qam", "Return");
      return sv.prepare(w);
    },
    exportBundle(w, head, file) { git(w.checkout, "bundle", "create", file, w.base + "..HEAD"); },
  };
  t.after(async () => { await workers?.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    project, spec, sv, runs, ranks, impacts, messages,
    open() { return workers = manager(project, sv, { watch: false }); },
    async build(contents) {
      mode = contents;
      const { id } = workers.launch(spec);
      const result = await workers.wait(id);
      mode = undefined;
      assert.equal(result.status, "idle", result.error);
      await workers.inspect(id);
      return id;
    },
    sql(query, ...args) {
      const db = new DatabaseSync(join(project.state, "acceptance.sqlite"));
      try { return db.prepare(query).all(...args); } finally { db.close(); }
    },
  };
}
