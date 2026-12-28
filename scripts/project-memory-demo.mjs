import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const fixture = realpathSync(mkdtempSync(join(tmpdir(), "uc-recovery-")));
const project = join(fixture, "producer");
const worktree = join(fixture, "consumer");
const authority = join(fixture, "authority");
const cli = ["--import", "tsx", join(import.meta.dirname, "../src/memory/cli.ts")];
const opts = { encoding: "utf8", env: { PATH: process.env.PATH, HOME: fixture,
  NODE_NO_WARNINGS: "1", GIT_CONFIG_NOSYSTEM: "1" } };
const run = (args, value) => execFileSync(process.execPath, [...cli, ...args],
  { ...opts, input: value === undefined ? "" : JSON.stringify(value) }).trim();
const bind = (cwd, grant) => JSON.parse(run(["grant", authority, cwd], {
  epoch: "first", session: randomUUID(), expires: Date.now() + 300000, ...grant,
})).file;
const request = (op, params = {}, audience = "private") =>
  ({ schema: "uc.memory/1", requestId: randomUUID(), op, params, audience });
const remote = (command, file, cwd, ...operations) => {
  const input = [request("capabilities"), ...operations].map(x => JSON.stringify(x)).join("\n") + "\n";
  return execFileSync(process.execPath, [...cli, command, file, cwd], { ...opts, input })
    .trim().split("\n").map(line => JSON.parse(line)).slice(1);
};
const git = (...args) => execFileSync("git", ["-C", project, ...args], opts);
const client = new Client({ name: "independent-reader", version: "1" });

// Independent review exchange, no archive permissions on either binding.
function tryReview() {
  const session = randomUUID();
  const a = bind(project, { actor: "prices", host: "codex", destination: "service",
    permissions: ["assign", "coordinate", "publish"] });
  const b = bind(worktree, { actor: "billing", host: "claude", destination: "service", session,
    permissions: ["coordinate"], references: [
      { file: "units.txt", family: "price", edition: "c2", work: "invoice" },
    ] });
  function call(file, op, params = {}) {
    const [response] = remote("host", file, file === a ? project : worktree, request(op, params));
    assert.equal(response.error, undefined);
    return response.items;
  }
  const assign = { work: "invoice", owner: "billing", channel: "invoice-task", modules: ["invoice"], generation: 0 };
  call(a, "assign", assign);
  function publish(edition, body, expected) {
    const family = "price";
    call(a, "stageEdition", { family, edition, body, depends: [], suite: "units", property: "unit",
      digest: createHash("sha256").update(body).digest("hex") });
    return call(a, "publish", { family, edition, expected, summary: "Units changed to " + body })[0];
  }
  publish("c2", "decimal", 0);
  run(["observe", b], { cwd: worktree, session_id: session, hook_event_name: "PostToolUse",
    tool_name: "Read", tool_use_id: "open", tool_input: { file_path: "units.txt" } });
  const [review] = publish("c3", "cents", 1).affected;
  assert.equal(review.label, "possible");
  const [notice] = call(b, "signals");
  assert.equal(notice.author, "workspace");
  assert.equal(notice.channel, assign.channel);
  const base = { review: review.id, generation: 1 };
  const [question] = call(a, "send", { ...base, body: "Does the import divide by 100?" });
  const [reply] = call(b, "send", { ...base, replyTo: question.id, request: true,
    body: "Checking. Is the decimal source still supported?", disposition: "dispute" });
  assert.equal(call(a, "signals")[0].message, reply.id);
  call(a, "send", { ...base, replyTo: reply.id, disposition: "seen", body: "Seen" });
  for (const actor of [a, b]) assert.equal(call(actor, "inbox").length, 0);
  const [stored] = call(b, "reviews");
  assert.equal(stored.messages[0].ack, reply.id);
  assert.equal(stored.reviewed, undefined);
  return { dependency: stored.label, channel: stored.channel, senders: stored.messages.map(m => m.author),
    pending: 0, reviewed: Boolean(stored.reviewed) };
}

try {
  mkdirSync(project);
  git("init", "-q");
  writeFileSync(join(project, "units.txt"), "decimal\n");
  git("add", "units.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", "Disposable reference");
  git("worktree", "add", "--quiet", "--detach", worktree);
  run(["init", authority, project]);
  const classes = ["proposal", "dispatch", "test_result", "gap"];
  const producer = bind(project, { actor: "producer", host: "executor", destination: "service",
    classes, shared: classes, permissions: ["capture", "standing", "body", "read", "erase"] });
  const reader = bind(worktree, { actor: "successor", host: "codex", destination: "model",
    permissions: ["read", "team", "sql"] });
  const messages = ["invoice import failed with cents", "invoice scale check failed", "invoice accepted with decimal units"];
  const receipts = messages.map((message, i) => JSON.parse(run(["measure", producer, project,
    process.execPath, "-e", "process.stdout.write(" + JSON.stringify(message) + "); process.exitCode=" + (i === 2 ? 0 : 1)],
  { action: "try-" + i, turn: "first", call: "verify-" + i, targets: ["units.txt"], approveStdout: true,
    grounding: { status: "cited", sources: [{ resource: "currency", revision: "c3", property: "units" }] } })));
  assert.deepEqual(receipts.map(r => r.terminal), ["failure", "failure", "success"]);
  const [privateResult] = remote("host", producer, project,
    request("capture", { native: "private-sample", private: true, kind: "test_result", text: "unshared marker" }),
    request("capture", { native: "gap", kind: "gap" }));
  const hidden = privateResult.items[0].ref;
  const [sessions, search, list, denied] = remote("agent", reader, worktree, request("sessions", {}, "project"),
    request("search", { terms: ["invoice"] }, "project"),
    request("query", { sql: "SELECT action_ref, result FROM actions ORDER BY action_ref LIMIT 25" }, "project"),
    request("read", { ref: hidden }, "project"));
  assert.equal(sessions.items[0].coverage, "partial");
  assert.equal(denied.error, "UNAVAILABLE");
  assert.equal(search.items.length, 3);
  assert.deepEqual(list.items.map(x => x.result), ["failure", "failure", "success"]);
  const [turns, read, missing, sources] = remote("agent", reader, worktree,
    request("turns", { session: sessions.items[0].session_ref, turn: "first", limit: 20 }, "project"),
    request("read", { ref: receipts[2].publication, encoding: "text" }, "project"),
    request("search", { terms: ["unshared"] }, "project"),
    request("sources", { resource: "currency" }, "project"));
  assert.equal(turns.items.length, 9);
  assert.equal(read.items[0].body, messages[2]);
  assert.equal(missing.items.length, 0);
  assert.equal(sources.items.length, 3);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...cli, "mcp", reader, worktree],
    env: opts.env, stderr: "pipe" }));
  const operations = (await client.listTools()).tools.map(x => x.name);
  assert(operations.includes("uc_read") && !operations.includes("uc_capture") && !operations.includes("uc_state"));
  const exact = await client.callTool({ name: "uc_read", arguments: { audience: "project",
    params: { ref: receipts[0].publication, encoding: "text" } } });
  assert.equal(exact.structuredContent.items[0].body, messages[0]);
  const evidence = await client.callTool({ name: "thoughtbox_execute", arguments: {
    code: 'async () => (await tb.memory.search({audience:"project",terms:["invoice"]})).items.map(x=>x.text)',
  } });
  assert.deepEqual(JSON.parse(evidence.content[0].text).result.sort(), [...messages].sort());
  remote("host", producer, project, request("withdraw", { ref: receipts[2].outcome }));
  const after = await client.callTool({ name: "uc_read", arguments: { audience: "project",
    params: { ref: receipts[2].publication } } });
  assert.equal(JSON.parse(after.content[0].text).error, "UNAVAILABLE");
  const review = tryReview();
  console.log(JSON.stringify({ status: "passed", outcomes: list.items, observed: turns.items.length,
    coverage: sessions.items[0].coverage, withheld: denied.error, exact: read.items[0].body,
    afterWithdrawal: "UNAVAILABLE", review, transports: ["stdio", "MCP", "Code Mode"] }, null, 2));
} finally {
  await client.close();
  rmSync(fixture, { recursive: true, force: true });
}
