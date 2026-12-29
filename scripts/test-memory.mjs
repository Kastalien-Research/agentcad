import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  cpSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki, hook } from "../plugins/unicomplex-impact/wiki.mjs";
import { initialize, issue, uid, revoke } from "../src/memory/authority.ts";
import { channel } from "../src/memory/channel.ts";
import { request } from "../src/memory/service.ts";

const plugin = resolve(import.meta.dirname, "../plugins/unicomplex-impact");
const cli = resolve(import.meta.dirname, "project-memory.mjs");
const pair = resolve(import.meta.dirname, "memory-pair.mjs");
const demo = resolve(import.meta.dirname, "memory-demo.mjs");
const standalone = resolve(import.meta.dirname, "../packages/decision-wiki");
const version = { schema: "uc.memory/1" };
const exec = promisify(execFile);
function scene(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "uc-history-")));
  const root = join(dir, "work");
  const next = join(dir, "other");
  const state = join(dir, "state");
  process.env.UNICOMPLEX_STATE_DIR = join(dir, "enrolled");
  delete process.env.UNICOMPLEX_COORDINATION;
  delete process.env.UNICOMPLEX_CAPTURE;
  t.after(() => {
    delete process.env.UNICOMPLEX_COORDINATION;
    delete process.env.UNICOMPLEX_CAPTURE;
    rmSync(dir, { force: true, recursive: true });
  });
  mkdirSync(join(root, ".claude"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/invoice.js"), "export default 1250\n");
  writeFileSync(join(root, ".gitignore"), ".claude/\n");
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=uc@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { stdio: "pipe" },
    );
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "seed");
  git("worktree", "add", "--detach", next);
  enableProject(root);
  const { id } = projectLocation(root);
  const project = { id, root, worktree: root };
  return { dir, root, next, state, project };
}
function node(script, args = [], input) {
  const output = execFileSync(process.execPath, ["--import", "tsx", script, ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf8",
    stdio: "pipe",
  });
  return output.trim() ? JSON.parse(output) : null;
}

for (const host of ["codex", "claude"])
  test("independent-process recovery without a handoff from " + host, (t) => {
    const { state, root, next } = scene(t);
    node(demo, ["prepare", state, root, host, next]);
    const file = join(state, "successor.json");
    const session = uid();
    const send = (event, extra = {}) => {
      const value = { hook_event_name: event, cwd: root, session_id: session, ...extra };
      const result = spawnSync(process.execPath, [join(plugin, "dist/memory-observer.cjs")], {
        env: {
          PATH: process.env.PATH,
          UNICOMPLEX_CAPTURE: join(state, "observer.json"),
          NODE_NO_WARNINGS: "1",
        },
        cwd: root,
        input: JSON.stringify(value),
        encoding: "utf8",
      });
      assert.equal(result.status, 0);
      assert.equal(result.stdout, "");
      return result.stderr;
    };
    assert.equal(send("SessionStart"), "");
    assert.match(send("SessionStart", { session_id: "wrong" }), /partial/);
    const expected = [];
    for (const scale of [1, 10, 100]) {
      const input = {
        tool_name: "Bash",
        tool_use_id: "g" + scale,
        ...(host === "codex" ? { turn_id: "one" } : { prompt_id: "one" }),
      };
      assert.equal(send("PreToolUse", input), "");
      const n = Number(readFileSync(join(root, "src/invoice.js"), "utf8").split(" ").at(-1));
      const measure = spawnSync(
        process.execPath,
        [
          "-e",
          `const v=${n}/${scale};console.log("UC_OBSERVATION invoice",v===12.5?"passed":"failed",v);console.log("unapproved");process.exitCode=v===12.5?0:1`,
        ],
        { cwd: root, encoding: "utf8" },
      );
      assert.equal(measure.status, scale === 100 ? 0 : 1);
      expected.push(measure.stdout.split("\n")[0]);
      assert.equal(
        send("PostToolUse", {
          ...input,
          tool_response: host === "claude" ? { stdout: measure.stdout } : measure.stdout,
        }),
        "",
      );
    }
    // No close, task, summary, or outgoing handoff. A different process sees
    // the approved lines through the actual authorization and query boundary.
    const call = (op, params) =>
      node(cli, ["request", file], {
        ...version,
        op,
        requestId: uid(),
        params: { audience: "project", ...params },
      });
    const sessions = call("sessions", {}).items;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].coverage, "open");
    const turns = call("turns", { session: sessions[0].session_ref }).items;
    assert.equal(turns.find((x) => x.turn_ref === "one").refs.length, 6);
    const found = call("search", { terms: ["invoice"] }).items;
    assert.equal(found.length, 3);
    assert.equal(call("search", { terms: ["unapproved"] }).items.length, 0);
    const ordered = call("query", {
      sql: "SELECT ref,provenance FROM events WHERE kind = ? ORDER BY ordinal",
      bindings: ["returned"],
    }).items;
    assert.deepEqual(
      ordered.map((x) => x.provenance),
      ["host", "host", "host"],
    );
    const lines = ordered.map((row) => call("read", { ref: row.ref, encoding: "text" }).items[0].content);
    assert.deepEqual(lines, expected);
    assert.deepEqual(
      node(demo, ["recover", state])
        .filter((e) => e.text)
        .map((e) => e.text),
      expected,
    );
    t.diagnostic(JSON.stringify({ host, lines, coverage: "open", witness: "tagged returned output" }));
  });

const description = {
  statement: "Treat invoice prices as cents.",
  rationale: "A missing unit corrupts reports.",
  reversal: "Replace with an edition that defines decimals.",
  modules: ["billing"],
};
function wiki(root) {
  writeFileSync(
    join(root, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        billing: { globs: ["src/**"], gate: true },
        api: { globs: ["src/invoice*"] },
        other: { globs: ["ui/**"] },
      },
    }),
  );
  return openWiki(root);
}
for (const host of ["claude", "codex"])
  test("recipient check, replacement, hold and receipt in " + host, (t) => {
    const { state, root } = scene(t);
    const api = wiki(root);
    api.record({ ...description, statement: "All modules", modules: ["*"] });
    const old = api.record({ ...description, rationale: "Old rationale " + "s".repeat(53000) });
    api.record({ ...description, statement: "Overlap", modules: ["api"] });
    const session = uid();
    const input = {
      cwd: root,
      session_id: session,
      tool_name: "Edit",
      tool_input: { file_path: join(root, "src/invoice.js") },
      ...(host === "codex" ? { turn_id: "turn" } : {}),
    };
    process.env.UNICOMPLEX_COORDINATION = join(state, "reader.json");
    hook("session-start", input);
    node(pair, ["bind", state, root, host, session, "billing"]);
    const denied = () => {
      const attempt = { ...input, tool_use_id: uid() };
      return {
        attempt,
        details: hook("pre-tool-use", attempt)?.hookSpecificOutput,
      };
    };
    const accept = ({ attempt, details }) =>
      host === "codex"
        ? hook("pre-model-request", attempt)
        : hook("post-tool-batch", {
            ...attempt,
            tool_calls: [
              { tool_use_id: attempt.tool_use_id, tool_response: details.permissionDecisionReason },
            ],
          });
    const collect = () => {
      let text = "";
      for (let i = 0; i < 10; i++) {
        const frame = denied();
        if (!frame.details) return text;
        assert.equal(frame.details.permissionDecision, "deny");
        assert.equal(denied().details.permissionDecision, "deny");
        text += frame.details.additionalContext ?? frame.details.permissionDecisionReason;
        accept(frame);
      }
      assert.fail("Delivery did not terminate");
    };
    const initial = collect();
    assert.ok(initial.includes("s".repeat(5000)));
    assert.match(initial, /Overlap/);
    assert.equal(hook("stop", input).decision, "block");
    assert.equal(hook("stop", input), null);
    const first = node(pair, ["post", state, "First question"]);
    node(pair, ["post", state, "Second question"]);
    const held = denied();
    assert.equal(held.details.permissionDecision, "deny");
    node(pair, ["ack", state, first.message]);
    api.record({ ...description, statement: "New governing guidance", supersedes: old.id });
    node(pair, ["post", state, "During transmission"]);
    accept(held);
    const text = collect();
    for (const expected of [
      "All modules",
      "New governing guidance",
      description.reversal,
      description.rationale,
      "Overlap",
      "During transmission",
    ])
      assert.ok(text.includes(expected), expected);
    assert.equal(denied().details, undefined);
    assert.ok(
      (held.details.additionalContext ?? held.details.permissionDecisionReason).includes("Second question") ||
        text.includes("Second question"),
    );
    const items = node(pair, ["read", state]);
    assert.equal(items.filter((m) => m.request && !m.answer).length, 2);
    const early = node(pair, ["post", state, "Already seen"]);
    node(pair, ["ack", state, early.message]);
    assert.equal(denied().details, undefined);
    assert.equal(hook("stop", input), null);
    hook("post-compact", input);
    assert.match(collect(), /New governing guidance/);
    process.env.UNICOMPLEX_COORDINATION = join(state, "unavailable");
    assert.equal(denied().details.permissionDecision, "deny");
    assert.equal(readFileSync(join(root, "src/invoice.js"), "utf8"), "export default 1250\n");
  });

for (const host of ["claude", "codex"])
  test("an expired assignment cannot block a live wiki reread in " + host, (t) => {
    const { state, root, project } = scene(t);
    const api = wiki(root);
    api.record({ ...description, statement: "Global units", modules: ["*"] });
    api.record(description);
    api.record({ ...description, statement: "Overlapping API", modules: ["api"] });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const owner = initialize(state, project, { windowMs: 1000, intervalMs: 250 }).file;
    const session = uid();
    const grant = {
      host,
      tree: root,
      expires: now + 60000,
      destination: "local-host",
      roles: ["coordinate"],
    };
    const writer = issue(owner, { ...grant, actor: "producer", session: uid() }).file;
    const reader = issue(owner, { ...grant, actor: "consumer", session });
    process.env.UNICOMPLEX_COORDINATION = reader.file;
    const input = {
      cwd: root,
      session_id: session,
      tool_name: "Edit",
      tool_input: { file_path: join(root, "src/invoice.js") },
      ...(host === "codex" ? { turn_id: "turn" } : {}),
    };
    hook("session-start", input);
    const attempt = () => hook("pre-tool-use", { ...input, tool_use_id: uid() })?.hookSpecificOutput;
    const receive = () => {
      const call = { ...input, tool_use_id: uid() };
      const result = hook("pre-tool-use", call).hookSpecificOutput;
      assert.equal(result.permissionDecision, "deny");
      const text = result.additionalContext ?? result.permissionDecisionReason;
      for (const record of [
        "Global units",
        description.statement,
        description.rationale,
        description.reversal,
        "Overlapping API",
      ])
        assert.ok(text.includes(record), text);
      assert.equal(attempt().permissionDecision, "deny");
      if (host === "codex") hook("pre-model-request", call);
      else
        hook("post-tool-batch", {
          ...call,
          tool_calls: [{ tool_use_id: call.tool_use_id, tool_response: text }],
        });
      assert.equal(attempt(), undefined);
      return text;
    };
    receive();
    const ask = (task, ttl, modules = ["billing"]) => {
      channel(owner, "assign", { task, owner: "consumer", modules, expected: 0, expires: now + ttl }, uid());
      return channel(
        writer,
        "post",
        { task, generation: 1, request: true, body: "Question about " + task },
        uid(),
      );
    };
    ask("legacy", 500);
    ask("shipping", 5000, ["other"]);
    const live = ask("current", 5000);
    now += 1500; // No more reminders. Only the legacy assignment expired.
    const text = receive();
    assert.match(text, /Question about current/);
    assert.doesNotMatch(text, /Question about (legacy|shipping)/);
    channel(
      reader.file,
      "post",
      {
        task: "current",
        generation: 1,
        parent: live.message,
        request: false,
        body: "Seen",
        disposition: "seen",
      },
      uid(),
    );
    assert.equal(attempt(), undefined);
    revoke(owner, reader.identity);
    assert.equal(attempt().permissionDecision, "deny");
  });

test("the standalone artifact and bundle serialize competing replacements", async (t) => {
  const { root, dir } = scene(t);
  const isolated = join(dir, "standalone");
  cpSync(standalone, isolated, { recursive: true });
  const api = wiki(root);
  const first = api.record(description);
  const bytes = readFileSync(join(root, first.path));
  const cliArgs = [
    join(isolated, "src/cli.ts"),
    "-C",
    root,
    "decide",
    "--module",
    "billing",
    "--rationale",
    "Concurrent append",
    "--reversal",
    "Compare results.",
    "--supersedes",
    first.id,
    "--statement",
  ];
  const bundled = [
    "--input-type=module",
    "-e",
    `import {openWiki} from "./plugins/unicomplex-impact/wiki.mjs";
    openWiki(process.argv[1]).record(${JSON.stringify({ ...description, statement: "bundled", supersedes: first.id })});`,
    root,
  ];
  const results = await Promise.allSettled(
    [[...cliArgs, "standalone"], [...cliArgs, "competitor"], bundled].map((args) =>
      exec(process.execPath, args),
    ),
  );
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.deepEqual(readFileSync(join(root, first.path)), bytes);
  assert.equal(readdirSync(join(root, "decisions")).filter((name) => name.startsWith("D-")).length, 2);
  assert.equal(api.decision(first.id).supersededBy, "D-0002");
  const check = spawnSync(process.execPath, [join(isolated, "src/cli.ts"), "-C", root, "lint"], {
    encoding: "utf8",
  });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("the operator CLI binds enrollment, indexes every matching module, and revokes access", (t) => {
  const { state, root } = scene(t);
  wiki(root);
  const admin = node(cli, ["init", state, root], { capture: true, bodies: true });
  const worker = node(cli, ["grant", admin.file], {
    actor: "writer",
    host: "cooperator",
    session: uid(),
    tree: root,
    destination: "local-host",
    roles: ["capture", "read"],
    expires: Date.now() + 60000,
  });
  const source = { resource: "pricing/terms", revision: "c2", property: "amount units" };
  const event = {
    kind: "proposal",
    native: "call1",
    targets: ["src/invoice.js"],
    grounding: { status: "cited", sources: [source] },
  };
  node(cli, ["capture", worker.file], { key: "capture1", event });
  const inspect = () =>
    node(cli, ["request", worker.file], {
      ...version,
      requestId: uid(),
      op: "sources",
      params: { resource: source.resource },
    });
  const rows = inspect().items;
  assert.deepEqual(rows.map((row) => row.module_ref.split("@")[0]).sort(), ["api", "billing"]);
  assert.ok(rows.every((row) => row.result === "unknown"));
  node(cli, ["revoke", admin.file, worker.identity]);
  assert.throws(inspect, /UNAUTHENTICATED/);
});

test("a process dying before or after commit can safely retry an authorized release", (t) => {
  const { state, root, project } = scene(t);
  const owner = initialize(state, project, {
    capture: true,
    bodies: true,
    release: true,
    projectReads: true,
    standing: ["observation"],
  }).file;
  const grant = { host: "cooperator", tree: root, expires: Date.now() + 120000, destination: "local-host" };
  const { file } = issue(owner, {
    ...grant,
    session: uid(),
    roles: ["capture", "share", "read"],
    actor: "a",
  });
  const successor = issue(owner, { ...grant, session: uid(), roles: ["project", "read"], actor: "b" }).file;
  const payload = { key: uid(), event: { kind: "observation", native: uid(), text: "invoice calibration" } };
  const run = (stage) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import {transact} from "./src/memory/authority.ts";
    import {ingest} from "./src/memory/intake.ts";
    import {readFileSync} from "node:fs";
    const {event,key}=JSON.parse(readFileSync(0,"utf8"));
    transact(process.argv[1],"capture",ctx=>{
      ingest(ctx,event,key);
      if(process.argv[2]==="before")process.exit(77);
    });
    process.exit(78);
  `,
        file,
        stage,
      ],
      { input: JSON.stringify(payload) },
    );
  const refs = (credential, audience) =>
    request(credential, { ...version, requestId: uid(), op: "select", params: { audience } }).items.map(
      (row) => row.ref,
    );
  assert.equal(run("before").status, 77);
  assert.deepEqual(refs(file, "personal"), []);
  assert.deepEqual(refs(successor, "project"), []);
  assert.equal(run("after").status, 78);
  const receipt = node(cli, ["receipt", file], { key: payload.key, audience: "project" });
  const first = node(cli, ["capture", file], payload);
  assert.deepEqual(receipt, { ref: first.project.ref, status: "admitted" });
  assert.deepEqual(node(cli, ["capture", file], payload), first);
  assert.deepEqual(refs(file, "personal"), [first.local.ref]);
  assert.deepEqual(refs(successor, "project"), [first.project.ref]);
  assert.notEqual(first.project.ref, first.local.ref);
});

test("a cooperating host sees one wake per slot after process restart and stops on a directed receipt", (t) => {
  const { state, root, project } = scene(t);
  const owner = initialize(state, project).file;
  const base = {
    host: "cooperator",
    tree: root,
    expires: Date.now() + 120000,
    destination: "local-host",
    roles: ["watch", "coordinate"],
  };
  const a = issue(owner, { ...base, actor: "a", session: uid() }).file;
  const b = issue(owner, { ...base, actor: "b", session: uid() }).file;
  const common = { task: "invoice", generation: 1 };
  channel(
    owner,
    "assign",
    { task: "invoice", owner: "b", modules: ["billing"], expected: 0, expires: base.expires },
    uid(),
  );
  const post = (credential, params) =>
    node(cli, ["channel", credential], { key: uid(), method: "post", params: { ...common, ...params } });
  const wake = (credential) => node(cli, ["watch", credential, "once"]);
  const question = post(a, { body: "Have the units changed?", request: true });
  assert.equal(wake(b).item.message, question.message);
  assert.equal(wake(b), null);
  const reply = post(b, { body: "Seen", disposition: "seen", request: false, parent: question.message });
  assert.equal(wake(a).item.message, reply.message);
  assert.equal(wake(b), null);
  const next = post(a, { body: "Does the change affect discounts?", request: true });
  assert.equal(wake(b).item.message, next.message);
  assert.equal(wake(a), null);
});

test("two separate MCP transports use the same grants and update resource reads after revocation", async (t) => {
  const { state, root, project } = scene(t);
  const owner = initialize(state, project, { capture: true, bodies: true, state: true, models: true }).file;
  const session = uid();
  const worker = issue(owner, {
    tree: root,
    roles: ["capture", "read"],
    actor: "actor",
    host: "codex",
    session,
    task: "invoice",
    scope: "worker-scope",
    expires: Date.now() + 60000,
    destination: "model",
  });
  const { local } = node(cli, ["capture", worker.file], {
    key: "proposal",
    event: { kind: "observation", native: "n", text: "Exact trial bytes" },
  });
  async function client(mode) {
    const c = new Client({ name: "uc-test", version: "1" });
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", cli, mode, worker.file],
        env: { ...getDefaultEnvironment(), NODE_NO_WARNINGS: "1" },
        stderr: "pipe",
      }),
    );
    t.after(() => c.close());
    return c;
  }
  const direct = await client("mcp");
  assert.ok((await direct.listTools()).tools.some((t) => t.name === "memory_read"));
  const resource = (await direct.listResources()).resources[0];
  assert.ok((await direct.readResource(resource)).contents.length);
  const code = await client("code-mode");
  const args = {
    code: `async()=> (await tb.memory.read({ref:"${local.ref}",encoding:"text"})).items[0].content`,
  };
  const result = await code.callTool({ name: "thoughtbox_execute", arguments: args });
  assert.equal(JSON.parse(result.content[0].text).result, "Exact trial bytes");
  revoke(owner, worker.identity);
  const blocked = await direct.callTool({ name: "memory_read", arguments: { params: { ref: local.ref } } });
  assert.equal(blocked.isError, true);
  assert.ok(!JSON.stringify(blocked).includes("Exact trial bytes"));
  await assert.rejects(direct.readResource(resource));
});
