// Disposable cross-process succession test. The successor receives only the
// symptom, the location of its own credential and a fresh independent worktree.
import "tsx/esm";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const { Archive } = await import("../src/memory/vault.ts");
const { Desk } = await import("../src/memory/base.ts");
const { Reader } = await import("../src/memory/reader.ts");
const [stage, worktree, profile] = process.argv.slice(2);
const save = (path, obj) => writeFileSync(path, JSON.stringify(obj), { mode: 0o600, flag: "wx" });

if (!stage) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-succession-")));
  try {
    process.env.UNICOMPLEX_STATE_DIR = join(root, "state");
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-C",
          first,
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { stdio: "pipe" },
      );
    git("init", "-q");
    save(join(first, "sample.json"), { units: "c2", amount: 1250, expected: 12.5 });
    git("add", "sample.json");
    git("commit", "-qm", "Sample input");
    git("worktree", "add", "--detach", "-q", second);
    enableProject(first, "http://127.0.0.1:1/"); // local enrollment only, never contacted
    const p = projectLocation(first);
    assert.equal(p.id, projectLocation(second).id);
    const home = Desk.initialize(p, { features: ["capture", "project", "publish", "private", "bodies", "sql"] });
    const d = new Desk(home);
    try {
      const archive = new Archive(d);
      archive.provision();
      archive.provision("first");
      const bind = (actor, path) =>
        d.bind({
          host: "cooperating",
          actor,
          worktree: path,
          tree: git("rev-parse", "HEAD").toString().trim(),
          native: randomUUID(),
          expires: Date.now() + 300000,
          adapter: "sample-1",
          environment: "local",
          toolVersion: "checker-1",
        });
      const sid = bind("first", first);
      const rights = ["capture", "project", "publish", "private", "bodies"];
      save(join(root, "first.json"), {
        home,
        host: d.issue(sid, "host", rights),
        executor: d.issue(sid, "executor", rights),
      });
      save(join(root, "second.json"), { home, reader: d.issue(bind("second", second), "reader", ["project", "sql"]) });
    } finally {
      d.close();
    }
    const invoke = (name, path) =>
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), name, path, join(root, name + ".json")], {
        encoding: "utf8",
        cwd: path,
      });
    invoke("first", first);
    const result = JSON.parse(invoke("second", second));
    assert.equal(result.failures, 2);
    assert.equal(result.passed, 1);
    assert.equal(result.privateHits, 0);
    assert.equal(result.sessions, 1);
    assert.equal(result.total, 12);
    assert.equal(readFileSync(join(second, "answer.txt"), "utf8"), "12.50");
    console.log(JSON.stringify({ ...result, artifact: "12.50", worktrees: 2, processes: 2 }, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  const cfg = JSON.parse(readFileSync(profile, "utf8"));
  const d = new Desk(cfg.home);
  try {
    const archive = new Archive(d);
    if (stage === "first") {
      const append = (key, event, view = "project") => archive.append(key, view, [{ ...event, nonce: randomUUID() }]);
      append(cfg.host, { kind: "started" });
      append(cfg.host, { kind: "returned", text: "unrelated control crimson" }, "private");
      for (const [index, factor] of [1, 10, 100].entries()) {
        const action = "check-" + index;
        const meta = { turn: "diagnosis", action, call: action, tool: "units-test" };
        append(cfg.host, {
          ...meta,
          kind: "proposal",
          grounding: { status: "cited", sources: [{ resource: "currency", revision: "c2", property: "minor units" }] },
        });
        append(cfg.executor, { ...meta, kind: "dispatched" });
        const run = spawnSync(
          process.execPath,
          [
            "-e",
            `
          const v=require("./sample.json");
          const amount=v.amount/Number(process.argv[1]);
          console.log("invoice discrepancy",v.units,"divisor",process.argv[1],"actual",amount.toFixed(2));
          process.exitCode=amount===v.expected?0:1;
        `,
            String(factor),
          ],
          { cwd: worktree, encoding: "utf8" },
        );
        assert.ok([0, 1].includes(run.status));
        append(cfg.executor, {
          ...meta,
          kind: "test_result",
          outcome: run.status === 0 ? "passed" : "failed",
          text: run.stdout.trim() + " exit " + run.status,
        });
      }
      append(cfg.host, { kind: "gap", lost: 1 });
      append(cfg.host, { kind: "proposal", turn: "next", call: "unknown", action: "pending" });
      // Exit abruptly. No summary, close event, Hub task or publication command.
    } else if (stage === "second") {
      const api = new Reader(archive);
      const read = (op, params = {}) =>
        api.call(cfg.reader, { schema: "uc.memory/1", view: "project", requestId: randomUUID(), op, params });
      const history = read("sessions");
      const hits = read("search", { terms: ["discrepancy"], kinds: ["test_result"] });
      const table = read("query", {
        sql: "SELECT result, outcome_ref FROM actions WHERE result = ? LIMIT 10",
        bindings: ["passed"],
      });
      const failed = read("query", { sql: "SELECT count(*) AS n FROM actions WHERE result = ?", bindings: ["failed"] });
      const prior = read("read", { ref: table.items[0].outcome_ref, encoding: "text" }).items[0];
      assert.ok(hits.items.some((h) => h.ref === prior.ref));
      const turns = read("turns", { session: hits.items[0].session });
      assert.ok(turns.items.some((t) => t.status === "incomplete"));
      const match = /discrepancy (\w+) divisor (\d+) actual/.exec(prior.bytes);
      const sample = JSON.parse(readFileSync(join(worktree, "sample.json"), "utf8"));
      assert.equal(match[1], sample.units);
      writeFileSync(join(worktree, "answer.txt"), (sample.amount / Number(match[2])).toFixed(2));
      console.log(
        JSON.stringify({
          sessions: history.items.length,
          coverage: history.coverage,
          failures: failed.items[0].n,
          passed: table.items.length,
          total: turns.items.flatMap((t) => t.events).length,
          privateHits: read("search", { terms: ["crimson"] }).items.length,
          evidence: prior.bytes,
          digest: prior.digest,
        }),
      );
    }
  } finally {
    d.close();
  }
}
