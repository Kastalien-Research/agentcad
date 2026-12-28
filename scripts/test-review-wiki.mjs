import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { grant, hash, initialize, revoke, uid } from "../src/memory/core.ts";
import { Broker, wire } from "../src/memory/service.ts";

const config = { version: 1, modules: {
  core: { globs: ["src/**"], gate: true }, api: { globs: ["src/api/**"] }, unrelated: { globs: ["ui/**"] },
} };

function create(t, host) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uc-wiki-review-")));
  const cwd = join(dir, "project");
  process.env.UNICOMPLEX_STATE_DIR = join(dir, "enrollment");
  t.after(() => {
    delete process.env.UNICOMPLEX_REVIEW_CREDENTIAL;
    delete process.env.UNICOMPLEX_STATE_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(cwd, "src/api"), { recursive: true });
  writeFileSync(join(cwd, ".claude/decision-wiki.json"), JSON.stringify(config));
  writeFileSync(join(cwd, "src/api/price.js"), "original");
  enableProject(cwd);
  const wiki = openWiki(cwd);
  function decide(module, marker, supersedes) {
    return wiki.record({ modules: [module], statement: "Read " + marker, rationale: "because " + marker,
      evidence: "observed", reversal: "unless " + marker, supersedes });
  }
  decide("*", "global");
  decide("core", "overlap");
  const first = decide("api", "initial");
  const authority = initialize(join(dir, "reviews"), cwd).dir;
  const session = uid();
  const bind = (actor, permissions) => grant(authority, cwd, { session, actor, permissions,
    host, epoch: "ctx", expires: Date.now() + 60000, destination: "service" });
  const profile = bind("B", ["coordinate"]);
  process.env.UNICOMPLEX_REVIEW_CREDENTIAL = profile.file;
  const a = Broker.open(bind("A", ["assign", "publish", "coordinate"]).file, cwd);
  const b = Broker.open(profile.file, cwd);
  const call = (client, op, params = {}) =>
    client.call({ schema: wire, op, requestId: uid(), params }, true).items;
  call(a, "assign", { work: "invoice", channel: "invoice-task", generation: 0, owner: "B", modules: ["api"] });
  let serial = 0;
  function arrive() {
    const body = "price" + serial;
    const family = "price";
    call(a, "stageEdition", { family, edition: body, body, digest: hash(body), depends: [], suite: "v1", property: "unit" });
    return call(a, "publish", { family, edition: body, expected: serial++, summary: "new units", added: ["invoice"] })[0];
  }
  const input = { cwd, session_id: session, ...(host === "codex" && { turn_id: "t" }),
    tool_name: host === "codex" ? "apply_patch" : "Bash",
    tool_input: { command: host === "codex"
      ? "*** Begin Patch\n*** Delete File: src/api/price.js\n*** End Patch" : "rm src/api/price.js" } };
  hook("session-start", input);
  function attempt(override = {}) {
    const call = { ...input, tool_use_id: uid(), ...override };
    const result = hook("pre-tool-use", call);
    if (!result) return;
    const denied = result.hookSpecificOutput;
    assert.equal(denied.permissionDecision, "deny");
    const text = denied.additionalContext ?? denied.permissionDecisionReason;
    function boundary() {
      if (host === "codex") hook("pre-model-request", call);
      else hook("post-tool-batch", { ...call, tool_calls: [{ tool_use_id: call.tool_use_id, tool_response: text }] });
    }
    return { text, boundary };
  }
  const pending = () => call(b, "inbox");
  const seen = m => call(b, "send", { review: m.review, replyTo: m.id, generation: 1, disposition: "seen", body: "Seen" });
  return { dir, cwd, authority, profile, pending, seen, first, attempt, arrive, decide, input };
}

for (const host of ["codex", "claude"]) {
  test(host + " groups unanswered requests and rechecks both arrivals and replacements during the hold", t => {
    const f = create(t, host);
    const initial = f.attempt();
    assert.match(initial.text, /unless initial/);
    initial.boundary();
    assert.equal(f.attempt(), undefined);
    f.arrive();
    f.arrive();
    const first = f.attempt();
    assert(first);
    for (const marker of ["global", "overlap", "initial"]) {
      assert(first.text.includes("because " + marker));
      assert(first.text.includes("unless " + marker));
    }
    assert.equal(f.pending().length, 2);
    for (const m of f.pending()) assert(first.text.includes(m.id));
    assert(f.attempt());
    assert.equal(readFileSync(join(f.cwd, "src/api/price.js"), "utf8"), "original");
    f.arrive();
    f.decide("api", "replacement", f.first.id);
    first.boundary();
    const late = f.attempt();
    assert(late.text.includes("unless replacement"));
    assert(late.text.includes(f.pending()[2].id));
    f.pending().forEach(f.seen);
    // An acknowledgment before the callback must not unlock this retry.
    assert(f.attempt());
    late.boundary();
    assert.equal(f.attempt(), undefined);
    f.arrive();
    const next = f.attempt();
    next.boundary();
    assert.equal(f.attempt(), undefined);
    assert.equal(f.attempt(), undefined);
    assert.equal(f.pending().length, 1);
    f.pending().forEach(f.seen);
    f.arrive();
    f.pending().forEach(f.seen);
    assert.equal(f.attempt(), undefined);
    assert.equal(hook("stop", f.input).decision, "block");
    assert.equal(hook("stop", f.input), null);
  });

  test(host + " leaves unrelated work alone, forgets a compacted receipt and holds when the route is revoked", t => {
    const f = create(t, host);
    f.attempt().boundary();
    assert.equal(f.attempt(), undefined);
    const other = { tool_name: "Edit", tool_input: { file_path: "ui/file.ts" } };
    f.attempt(other).boundary();
    f.arrive();
    assert.equal(f.attempt(other), undefined);
    const again = f.attempt();
    again.boundary();
    assert.equal(f.attempt(), undefined);
    hook("post-compact", f.input);
    assert.match(f.attempt().text, /unless global/);
    revoke(f.authority, f.profile.key);
    assert.match(f.attempt().text, /could not deliver/);
  });
}

test("a standalone copy and the pinned engine process the same Markdown without a Hub", t => {
  const f = create(t, "claude");
  const copy = join(f.dir, "standalone");
  const pinned = join(f.dir, "pinned");
  const path = join(import.meta.dirname, "..");
  cpSync(join(path, "packages/decision-wiki"), copy, { recursive: true });
  cpSync(realpathSync(join(path, "node_modules/decision-wiki")), pinned, { recursive: true });
  const ledger = join(f.cwd, "decisions", f.first.id + ".md");
  const original = readFileSync(ledger);
  const results = [copy, pinned].map(where => {
    const call = { ...f.input, session_id: uid(), tool_use_id: uid() };
    const output = execFileSync(process.execPath, [join(where, "src/cli.ts"), "-C", f.cwd, "hook", "pre-tool-use"],
      { cwd: f.dir, input: JSON.stringify(call), encoding: "utf8", env: { PATH: process.env.PATH } });
    return JSON.parse(output).hookSpecificOutput.permissionDecisionReason;
  });
  assert.equal(results[0], results[1]);
  assert.match(results[0], /unless global/);
  assert.deepEqual(readFileSync(ledger), original);
  assert(!existsSync(join(copy, "node_modules")));
});
