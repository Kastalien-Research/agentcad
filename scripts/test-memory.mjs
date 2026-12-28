import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

function setup(t, host) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pm-review-")));
  const cwd = join(root, "work");
  const home = join(root, "control");
  process.env.UNICOMPLEX_STATE_DIR = join(root, "state");
  t.after(() => {
    delete process.env.UNICOMPLEX_REVIEW_BINDING;
    delete process.env.UNICOMPLEX_STATE_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(cwd, "src/api"), { recursive: true });
  writeFileSync(join(cwd, "src/api/service.js"), "before");
  writeFileSync(
    join(cwd, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        service: { globs: ["src/**"], gate: true },
        api: { globs: ["src/api/**"] },
        unrelated: { globs: ["web/**"] },
      },
    })
  );
  enableProject(cwd);
  const wiki = openWiki(cwd);
  for (const module of ["*", "api", "service", "unrelated"]) {
    wiki.record({
      modules: [module],
      statement: "Rule for " + module,
      rationale: module + " full rationale",
      reversal: module + " reversal",
    });
  }
  const action = (op, ...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "tsx", join(import.meta.dirname, "review-fixture.mjs"), op, home, ...args],
        { encoding: "utf8" }
      )
    );
  process.env.UNICOMPLEX_REVIEW_BINDING = action("setup", cwd, host, "session", "api").UNICOMPLEX_REVIEW_BINDING;
  const input = { cwd, session_id: "session", tool_name: "Bash", tool_input: { command: "rm src/api/service.js" } };
  const attempt = (id, overrides = {}) =>
    hook("pre-tool-use", { ...input, tool_use_id: id, turn_id: host === "codex" ? id : undefined, ...overrides })
      ?.hookSpecificOutput;
  const boundary = (id, text) =>
    host === "codex"
      ? hook("pre-model-request", { ...input, turn_id: id })
      : hook("post-tool-batch", { ...input, tool_calls: [{ tool_use_id: id, tool_response: text }] });
  function full(id, expected) {
    const output = attempt(id);
    assert.equal(output.permissionDecision, "deny");
    const text = output.additionalContext ?? output.permissionDecisionReason;
    for (const module of ["*", "api", "service"])
      for (const field of ["full rationale", "reversal"])
        assert.ok(text.includes(module + " " + field), module + " missing " + field);
    assert.ok(!text.includes("unrelated full rationale"));
    if (expected) assert.ok(text.includes(expected));
    assert.equal(readFileSync(join(cwd, "src/api/service.js"), "utf8"), "before");
    return text;
  }
  return { action, attempt, boundary, full, input, wiki };
}

for (const host of ["claude", "codex"])
  test(host + " refresh includes globals, all overlaps and new questions without a reminder loop", (t) => {
    const { action, attempt, boundary, full, input, wiki } = setup(t, host);
    const first = full("a");
    assert.equal(attempt("parallel", host === "codex" ? { turn_id: "a" } : {}).permissionDecision, "deny");
    boundary("a", first);
    assert.equal(attempt("retry"), undefined);
    const { request } = action("ask", "Check the invoice unit.");
    const refresh = full("b", "Check the invoice unit.");
    assert.equal(attempt("sibling", host === "codex" ? { turn_id: "b" } : {}).permissionDecision, "deny");
    const second = action("ask", "What about rounding?", "2");
    boundary("b", refresh);
    const again = full("c", "What about rounding?");
    boundary("c", again);
    assert.equal(attempt("allowed"), undefined);
    assert.equal(attempt("again"), undefined);
    assert.equal(action("poll").waiting.length, 2);
    action("ack", request);
    action("ack", second.request);
    const third = action("ask", "Consider VAT.", "3");
    action("ack", third.request);
    assert.equal(attempt("seen"), undefined);
    assert.equal(hook("stop", input).decision, "block");
    hook("post-compact", input);
    full("new-context");
    assert.equal(wiki.decision("D-0003").sections.Rationale, "service full rationale");
  });

test("a lost review binding keeps a governed deletion held", (t) => {
  const { attempt, boundary, full } = setup(t, "claude");
  boundary("a", full("a"));
  assert.equal(attempt("retry"), undefined);
  process.env.UNICOMPLEX_REVIEW_BINDING += ".absent";
  assert.equal(attempt("missing").permissionDecision, "deny");
});

test("a copied standalone package upgrades and rolls back to the pin without losing ledger or curated text", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pm-package-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const candidate = join(root, "package");
  const pinned = join(root, "pin");
  cpSync(join(import.meta.dirname, "../packages/decision-wiki"), candidate, { recursive: true });
  cpSync(realpathSync(join(import.meta.dirname, "../node_modules/decision-wiki")), pinned, { recursive: true });
  mkdirSync(join(work, ".claude"), { recursive: true });
  writeFileSync(
    join(work, ".claude/decision-wiki.json"),
    JSON.stringify({ version: 1, modules: { api: { globs: ["src/**"] } } })
  );
  const run = (dir, ...args) =>
    execFileSync(process.execPath, [join(dir, "src/cli.ts"), "-C", work, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    }).trim();
  const record = (dir, statement, ...args) =>
    run(
      dir,
      "decide",
      "--module",
      "api",
      "--statement",
      statement,
      "--rationale",
      "Decimals preserve precision",
      "--reversal",
      "If the API changes",
      ...args
    );
  assert.equal(record(pinned, "First"), "D-0001");
  const decisions = join(work, "decisions");
  const path = join(work, "docs/wiki/api.md");
  const first = readFileSync(join(decisions, "D-0001.md"));
  writeFileSync(path, readFileSync(path, "utf8").replace("<!-- BEGIN", "Keep this explanation.\n\n<!-- BEGIN"));
  assert.equal(record(candidate, "Second", "--supersedes", "D-0001"), "D-0002");
  const second = readFileSync(join(decisions, "D-0002.md"));
  run(pinned, "generate");
  assert.deepEqual(readFileSync(join(decisions, "D-0001.md")), first);
  assert.deepEqual(readFileSync(join(decisions, "D-0002.md")), second);
  const page = readFileSync(path, "utf8");
  for (const term of ["Keep this explanation.", "Second", "Decimals preserve precision", "If the API changes"])
    assert.ok(page.includes(term), term);
  assert.equal(record(pinned, "Third", "--supersedes", "D-0002"), "D-0003");
  run(candidate, "lint");
});

// Exercise unmodified entry points in separate processes. Each child loads its
// engine and waits for the other before either can try to replace the record.
const rendezvous = `
  import { existsSync, writeFileSync } from "node:fs";
  await import(process.env.ENGINE);
  writeFileSync(process.env.LANE + ".ready", "ready");
  const until = Date.now() + 8000;
  while (!existsSync("go")) {
    if (Date.now() > until) throw Error("test rendezvous timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
  }
`;
const bundledWriter = `
  import { readFileSync } from "node:fs";
  const {openWiki} = await import(process.env.ENGINE);
  const result = openWiki(process.cwd()).record({
    modules:["api"], statement:process.env.LANE,
    rationale:readFileSync("reason","utf8"), reversal:"Recheck units.",
    supersedes:process.env.REPLACE || undefined,
  });
  console.log(result.id);
`;

for (const [name, kinds, replace] of [
  ["standalone", ["cli", "cli"], true],
  ["bundled", ["bundle", "bundle"], true],
  ["mixed", ["cli", "bundle"], true],
  ["unrelated appends", ["cli", "bundle", "cli", "bundle"], false],
])
  test("concurrent ledger publication with " + name, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pm-writers-")));
    const cwd = join(root, "work");
    process.env.UNICOMPLEX_STATE_DIR = join(root, "control");
    t.after(() => {
      delete process.env.UNICOMPLEX_STATE_DIR;
      rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude/decision-wiki.json"),
      JSON.stringify({ version: 1, modules: { api: { globs: ["src/**"] } } })
    );
    const reason = "Retain every digit across changes. ".repeat(1800) + "Final condition.";
    writeFileSync(join(cwd, "reason"), reason);
    const preload = join(cwd, "start.mjs");
    writeFileSync(preload, rendezvous);
    enableProject(cwd);
    const wiki = openWiki(cwd);
    wiki.record({ modules: ["api"], statement: "Original", rationale: "Historical reason." });
    const dir = join(cwd, "decisions");
    const original = readFileSync(join(dir, "D-0001.md"));
    const cli = join(import.meta.dirname, "../packages/decision-wiki/src/cli.ts");
    const runs = kinds.map((kind, index) => {
      const lane = "lane" + index;
      const args =
        kind === "cli"
          ? [
              cli,
              "decide",
              "--module",
              "api",
              "--statement",
              lane,
              "--rationale",
              "@reason",
              "--reversal",
              "Recheck units.",
              ...(replace ? ["--supersedes", "D-0001"] : []),
            ]
          : ["--input-type=module", "-e", bundledWriter];
      const child = spawn(process.execPath, ["--import", preload, ...args], {
        cwd,
        env: {
          PATH: process.env.PATH,
          UNICOMPLEX_STATE_DIR: process.env.UNICOMPLEX_STATE_DIR,
          ENGINE:
            kind === "cli"
              ? join(import.meta.dirname, "../packages/decision-wiki/api.ts")
              : join(import.meta.dirname, "../plugins/unicomplex-impact/wiki.mjs"),
          LANE: lane,
          REPLACE: replace ? "D-0001" : "",
        },
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      return {
        lane,
        child,
        done: once(child, "close").then(([status]) => ({ lane, status, id: stdout.trim(), stderr })),
      };
    });
    const ready = () => runs.every((r) => existsSync(join(cwd, r.lane + ".ready")));
    const until = Date.now() + 6000;
    while (!ready() && Date.now() < until && runs.every((r) => r.child.exitCode === null)) await delay(5);
    writeFileSync(join(cwd, "go"), "");
    const results = await Promise.all(runs.map((r) => r.done));
    assert.ok(ready(), JSON.stringify(results));
    const successful = results.filter((r) => r.status === 0);
    assert.equal(successful.length, replace ? 1 : kinds.length, JSON.stringify(results));
    if (replace) assert.match(results.find((r) => r.status !== 0).stderr, /already superseded by D-0002/);
    const ids = ["D-0001", ...successful.map((r) => r.id)].sort();
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
      readdirSync(dir)
        .filter((s) => s.endsWith(".md"))
        .sort(),
      ids.map((id) => id + ".md")
    );
    assert.deepEqual(readFileSync(join(dir, "D-0001.md")), original);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, ".index.json"), "utf8"))), ids);
    const reader = openWiki(cwd);
    assert.equal(reader.decision("D-0001").supersededBy, replace ? "D-0002" : undefined);
    const page = readFileSync(join(cwd, "docs/wiki/api.md"), "utf8");
    for (const { lane, id } of successful) {
      const saved = reader.decision(id);
      assert.equal(saved.sections.Statement, lane);
      assert.equal(saved.sections.Rationale, reason);
      assert.equal(saved.sections["Reversal conditions"], "Recheck units.");
      assert.equal(saved.supersedes, replace ? "D-0001" : undefined);
      assert.ok(page.includes(lane));
    }
    execFileSync(process.execPath, [cli, "lint", "--strict"], { cwd, env: { PATH: process.env.PATH } });
  });
