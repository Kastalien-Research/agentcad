import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pm-review-")));
  const cwd = join(base, "project");
  process.env.UNICOMPLEX_STATE_DIR = join(base, "state");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(
    join(cwd, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        core: { globs: ["src/**"] },
        invoice: { globs: ["src/i/**"] },
        pricing: { globs: ["other/**"] },
      },
    }),
  );
  mkdirSync(join(cwd, "src/i"), { recursive: true });
  writeFileSync(join(cwd, "src/i/x"), "before");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  enableProject(cwd);
  const wiki = openWiki(cwd);
  const seed = (module, statement, supersedes) =>
    wiki.record({
      modules: [module],
      statement,
      rationale: "Reason " + statement,
      reversal: "Revisit " + statement,
      supersedes,
    });
  seed("*", "global");
  seed("core", "overlap");
  const id = seed("invoice", "billing").id;
  return { cwd, wiki, seed, id };
}

for (const host of ["codex", "claude"])
  test(host + " waits for full scoped review with the archive disabled", (t) => {
    const { cwd, seed, id } = fixture(t);
    const session = "test-session";
    const call = (action, body) =>
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/review-fixture.mjs",
          cwd,
          host,
          session,
          "invoice",
          action,
          ...(body ? [body] : []),
        ],
        { encoding: "utf8" },
      );
    const tool =
      host === "codex"
        ? {
            turn_id: "turn",
            tool_name: "apply_patch",
            tool_input: { command: "*** Begin Patch\n*** Delete File: src/i/x\n*** End Patch" },
          }
        : { tool_name: "Bash", tool_input: { command: "rm src/i/x" } };
    const fire = (event, extra = {}) => {
      const text = execFileSync(
        process.execPath,
        ["plugins/unicomplex-impact/wiki.mjs", "hook", event, host],
        { input: JSON.stringify({ cwd, session_id: session, ...tool, ...extra }), encoding: "utf8" },
      );
      if (text) return JSON.parse(text).hookSpecificOutput;
    };
    const attempt = (tool_use_id) => fire("pre-tool-use", { tool_use_id });
    const deliver = (name, output) =>
      host === "codex"
        ? fire("pre-model-request")
        : fire("post-tool-batch", {
            tool_calls: [{ tool_use_id: name, tool_response: output.permissionDecisionReason }],
          });
    const held = (name, body) => {
      const output = attempt(name);
      assert.equal(output?.permissionDecision, "deny");
      const content = output.additionalContext ?? output.permissionDecisionReason;
      for (const term of ["global", "overlap", body]) assert.ok(content.includes(term), content);
      assert.equal(readFileSync(join(cwd, "src/i/x"), "utf8"), "before");
      return output;
    };
    fire("session-start");
    call("init");
    deliver("first", held("first", "Revisit billing"));
    assert.equal(attempt("permitted"), undefined);
    call("ask", "please verify");
    const refreshed = held("review", "please verify");
    assert.equal(attempt("sibling").permissionDecision, "deny");
    call("ask", "new question");
    seed("invoice", "replacement", id);
    deliver("review", refreshed);
    const next = held("next", "Revisit replacement");
    assert.match(next.additionalContext ?? next.permissionDecisionReason, /new question/);
    deliver("next", next);
    assert.equal(attempt("ok"), undefined);
    assert.equal(attempt("no loop"), undefined);
    assert.ok(JSON.parse(call("inbox")).every((m) => !m.acked));
    call("seen");
    call("ask");
    call("seen");
    assert.equal(attempt("already seen"), undefined);
    fire("post-compact");
    deliver("after compact", held("after compact", "Revisit replacement"));
    assert.equal(attempt("permitted after reset"), undefined);
    const dir = join(
      process.env.UNICOMPLEX_STATE_DIR,
      readdirSync(process.env.UNICOMPLEX_STATE_DIR).find((x) => x.length === 36),
    );
    const { b } = JSON.parse(readFileSync(join(dir, "review-fixture.json")));
    const owner = join(dir, "review-owner.json");
    const run = (args, data = {}) =>
      execFileSync(process.execPath, ["--import", "tsx", "src/memory/cli.ts", ...args], {
        input: JSON.stringify(data),
      });
    run(["revoke", owner, b.grant]);
    assert.match(attempt("revoked").permissionDecisionReason, /check unavailable/);
    run(["grant", owner, join(dir, "another.json")], {
      roles: ["coordinate"],
      tree: cwd,
      host,
      native: session,
      principal: "new",
      wiki: true,
      expires: Date.now() + 60000,
    });
    held("new principal on same session", "Revisit replacement");
  });

function concurrent(args, options) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: "ignore", ...options });
    child.once("close", (code) => resolve(code));
  });
}
for (const mode of ["standalone", "mixed", "plugin"])
  test(mode + " writers serialize on one ledger", async (t) => {
    const { cwd, id, wiki } = fixture(t);
    const cli = realpathSync("packages/decision-wiki/src/cli.ts");
    const plugin = realpathSync("plugins/unicomplex-impact/wiki.mjs");
    const command = (lane, replace) => {
      const statement = "writer " + lane;
      const override = replace ? { supersedes: id } : {};
      if (mode === "standalone" || (mode === "mixed" && lane === 1))
        return concurrent(
          [
            cli,
            "decide",
            "--module",
            "invoice",
            "--statement",
            statement,
            "--rationale",
            "reason",
            ...(replace ? ["--supersedes", id] : []),
          ],
          { cwd },
        );
      return concurrent(
        [
          "--input-type=module",
          "-e",
          "import {openWiki} from " +
            JSON.stringify(plugin) +
            ";openWiki(process.cwd()).record(" +
            JSON.stringify({ modules: ["invoice"], statement, rationale: "reason", ...override }) +
            ")",
        ],
        { cwd },
      );
    };
    const before = readFileSync(join(cwd, "decisions", id + ".md"));
    assert.deepEqual((await Promise.all([command(0, true), command(1, true)])).sort(), [0, 1]);
    assert.deepEqual(readFileSync(join(cwd, "decisions", id + ".md")), before);
    const follow = wiki.decision(id).supersededBy;
    assert.equal(wiki.decision(follow).supersedes, id);
    const appends = Promise.all([command(0, false), command(1, false)]);
    for (let i = 0; i < 6; i++) {
      assert.ok(wiki.read("invoice").context.includes(follow));
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.deepEqual(await appends, [0, 0]);
    assert.equal(readdirSync(join(cwd, "decisions")).filter((f) => f.endsWith(".md")).length, 6);
    assert.equal(Object.keys(JSON.parse(readFileSync(join(cwd, "decisions/.index.json")))).length, 6);
  });
