import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  cpSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(import.meta.dirname, "../packages/decision-wiki/src/cli.ts");
const bundle = join(import.meta.dirname, "../plugins/unicomplex-impact/dist/wiki-engine.cjs");
const engine = createRequire(import.meta.url)(bundle);
function sample(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "wiki-writer-")));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(
    join(cwd, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: { api: { globs: ["src/**"] } },
    }),
  );
  const wiki = engine.open({ root: cwd, worktree: cwd }, cwd);
  const directory = join(cwd, "decisions");
  const read = (file) => readFileSync(join(directory, file), "utf8");
  wiki.record({ modules: ["api"], statement: "Original", rationale: "Initial trial." });
  const original = read("D-0001.md");
  function record(mode, statement, replace) {
    const rationale = "Complete this record. ".repeat(1000) + "End.";
    const args =
      mode === "cli"
        ? [
            "--experimental-strip-types",
            cli,
            "-C",
            cwd,
            "decide",
            "--module",
            "api",
            "--statement",
            statement,
            "--rationale",
            rationale,
            ...(replace ? ["--supersedes", "D-0001"] : []),
          ]
        : [
            "--input-type=commonjs",
            "-e",
            "const cwd=process.cwd(); require(process.argv[1]).open({root:cwd,worktree:cwd},cwd).record(JSON.parse(process.argv[2]));",
            bundle,
            JSON.stringify({ modules: ["api"], statement, rationale, supersedes: replace ? "D-0001" : undefined }),
          ];
    return run(process.execPath, args, { cwd, env: { PATH: process.env.PATH, HOME: cwd }, timeout: 15000 });
  }
  return { record, original, read, wiki, directory };
}

for (const lanes of [
  ["cli", "cli"],
  ["bundle", "bundle"],
  ["cli", "bundle"],
]) {
  test("competing supersessions preserve one complete successor across " + lanes.join(" and "), async (t) => {
    const f = sample(t);
    const results = await Promise.allSettled(lanes.map((mode, index) => f.record(mode, "Winner " + index, true)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.match(results.find((r) => r.status === "rejected").reason.stderr, /already superseded/);
    const winner = "Winner " + results.findIndex((r) => r.status === "fulfilled");
    assert.equal(f.read("D-0001.md"), f.original);
    assert.equal(f.wiki.decision("D-0001").supersededBy, "D-0002");
    assert.equal(f.wiki.decision("D-0002").sections.Statement, winner);
    assert.match(f.wiki.decision("D-0002").sections.Rationale, /End\.$/);
    assert.ok(f.wiki.read("api").context.includes(winner));
    assert.equal(readdirSync(f.directory).filter((s) => s.endsWith(".md")).length, 2);
  });
}

test("overlapping appends survive independent readers and damaged ledgers fail closed", async (t) => {
  const f = sample(t);
  const snapshots = [];
  const timer = setInterval(() => snapshots.push(f.wiki.read("api").context), 10);
  try {
    await Promise.all(["cli", "bundle", "cli", "bundle"].map((mode, i) => f.record(mode, "Addition " + i, false)));
  } finally {
    clearInterval(timer);
  }
  assert.ok(snapshots.length && snapshots.every((value) => value.includes("Original")));
  const current = f.wiki.read("api").context;
  for (let index = 0; index < 4; index++) assert.ok(current.includes("Addition " + index));
  const index = JSON.parse(f.read(".index.json"));
  assert.equal(Object.keys(index).length, 5);
  unlinkSync(join(f.directory, "D-0005.md"));
  assert.throws(() => f.wiki.read("api"), /Missing decision D-0005/);
  assert.throws(
    () => f.wiki.record({ modules: ["api"], statement: "Reuse", rationale: "Never." }),
    /Missing decision/,
  );
  writeFileSync(join(f.directory, ".index.json"), "{");
  assert.throws(() => f.wiki.read("api"), /Invalid decision index/);
});

test("unpacked standalone distribution interoperates with the pin across a rollback", (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wiki-package-")));
  t.after(() => rmSync(tmp, { force: true, recursive: true }));
  const opts = {
    cwd: tmp,
    env: { PATH: process.env.PATH, HOME: tmp, npm_config_cache: join(tmp, "cache") },
    encoding: "utf8",
    stdio: "pipe",
  };
  const pinned = join(tmp, "pin");
  const candidate = join(tmp, "package");
  cpSync(realpathSync(join(import.meta.dirname, "../node_modules/decision-wiki")), pinned, { recursive: true });
  const file = execFileSync(
    "npm",
    ["pack", "--offline", "--silent", "--ignore-scripts", join(import.meta.dirname, "../packages/decision-wiki")],
    opts,
  ).trim();
  execFileSync("tar", ["-xzf", file], opts);
  for (const path of [
    "hooks/hooks.json",
    "bin/decision-wiki",
    ".claude-plugin/plugin.json",
    "src/v1.ts",
    "LICENSE",
  ]) {
    assert.ok(statSync(join(candidate, path)).isFile());
  }
  const repo = join(tmp, "project");
  mkdirSync(join(repo, ".claude"), { recursive: true });
  writeFileSync(
    join(repo, ".claude/decision-wiki.json"),
    JSON.stringify({ version: 1, modules: { api: { globs: ["src/**"] } } }),
  );
  const cli = (dir, ...args) =>
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", join(dir, "src/cli.ts"), "-C", repo, ...args],
      opts,
    );
  const flags = ["decide", "--module", "api", "--rationale", "Measured limit.", "--reversal", "New measurement."];
  cli(pinned, ...flags, "--statement", "Initial");
  const read = (id) => readFileSync(join(repo, "decisions", id + ".md"), "utf8");
  const old = read("D-0001");
  cli(candidate, ...flags, "--statement", "Successor", "--supersedes", "D-0001");
  const newer = read("D-0002");
  cli(pinned, "lint", "--strict");
  cli(pinned, ...flags, "--statement", "After switch");
  cli(candidate, "lint", "--strict");
  assert.equal(read("D-0001"), old);
  assert.equal(read("D-0002"), newer);
  assert.match(read("D-0003"), /After switch/);
});
