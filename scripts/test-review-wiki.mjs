import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

test("an independent CLI and bundled writer serialize a replacement and preserve both unrelated appends", async t => {
  const f = create(t, "claude");
  const predecessor = join(f.cwd, "decisions", f.first.id + ".md");
  const old = readFileSync(predecessor);
  const copy = join(f.dir, "standalone");
  cpSync(join(import.meta.dirname, "../packages/decision-wiki"), copy, { recursive: true });
  const plugin = new URL("../plugins/unicomplex-impact/wiki.mjs", import.meta.url).href;
  const core = pathToFileURL(join(copy, "index.ts")).href;
  const ready = join(f.dir, "ready.mjs");
  // Load the engines before releasing all four independent processes.
  writeFileSync(ready, `
    await import(process.env.ENGINE)
    await new Promise(resolve => {
      process.once("message", resolve)
      process.send("ready")
    })
    process.disconnect()
  `);
  const rationale = "Preserve this entire passage. ".repeat(2500).trim();
  writeFileSync(join(f.cwd, "why"), rationale);
  const jobs = ["cli", "plugin", "cli", "plugin"].map((kind, i) => {
    const label = "Writer " + i;
    const supersedes = i < 2 ? f.first.id : undefined;
    const entry = { modules: ["api"], statement: label, reversal: "Check the changed units.", supersedes };
    const args = kind === "cli"
      ? [join(copy, "src/cli.ts"), "decide", "--module", "api", "--statement", label, "--rationale", "@why",
        "--reversal", entry.reversal, ...(supersedes ? ["--supersedes", supersedes] : [])]
      : ["--input-type=module", "-e", `
        import { readFileSync } from "node:fs"
        const { openWiki } = await import(process.env.ENGINE)
        const saved = openWiki(process.cwd()).record({ ...${JSON.stringify(entry)}, rationale: readFileSync("why", "utf8") })
        console.log(saved.id)
      `];
    const child = spawn(process.execPath, ["--import", ready, ...args], { cwd: f.cwd, timeout: 15000,
      stdio: ["ignore", "pipe", "pipe", "ipc"], env: { PATH: process.env.PATH, HOME: f.dir,
        UNICOMPLEX_STATE_DIR: process.env.UNICOMPLEX_STATE_DIR, ENGINE: kind === "cli" ? core : plugin } });
    const started = once(child, "message").then(([message]) => message);
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", chunk => { output.stdout += chunk; });
    child.stderr.on("data", chunk => { output.stderr += chunk; });
    const result = once(child, "close").then(([status]) => ({ status, label, ...output }));
    return { child, started: Promise.race([started, result]), result };
  });
  const started = await Promise.all(jobs.map(j => j.started));
  for (const job of jobs) if (job.child.connected) job.child.send("start");
  const results = await Promise.all(jobs.map(j => j.result));
  assert.deepEqual(started, jobs.map(() => "ready"));
  const replacements = results.slice(0, 2);
  assert.deepEqual(replacements.map(r => r.status).sort(), [0, 1]);
  assert.match(replacements.find(r => r.status === 1).stderr, /already superseded/);
  assert.deepEqual(results.slice(2).map(r => r.status), [0, 0]);
  const wiki = openWiki(f.cwd);
  const index = JSON.parse(readFileSync(join(f.cwd, "decisions/.index.json"), "utf8"));
  assert.equal(Object.keys(index).length, 6);
  assert.deepEqual(readFileSync(predecessor), old);
  const successor = wiki.decision(f.first.id).supersededBy;
  for (const r of results.filter(r => r.status === 0)) {
    const id = r.stdout.trim();
    const saved = wiki.decision(id);
    assert.equal(saved.sections.Statement, r.label);
    assert.equal(saved.sections.Rationale, rationale);
    assert.equal(saved.supersedes, id === successor ? f.first.id : undefined);
    assert(index[id]);
    assert(wiki.read("api").context.includes(r.label));
  }
  assert.equal(successor, replacements.find(r => r.status === 0).stdout.trim());
  assert.equal(execFileSync(process.execPath, [join(copy, "src/cli.ts"), "generate"],
    { cwd: f.cwd, encoding: "utf8" }), "");
});
