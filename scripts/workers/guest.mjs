// Bundled by the host. Runs as SandVault's user, including the native
// clients, their hooks, the stdio MCP adapter and every Git worktree action.
import { execFileSync, spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, opendirSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { changePaths } from "../../packages/decision-wiki/src/core/targets.ts";
import { inScope, path, serve, workerTools } from "./protocol.mjs";
import { checkAuth, observeClaude } from "./clients.mjs";

const [mode, first, second, third, fourth, fifth] = process.argv.slice(2);
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const deny = error => ({ hookSpecificOutput: { hookEventName: "PreToolUse",
  permissionDecision: "deny", permissionDecisionReason: "Worker change held. " + error.message } });

async function request(name, input) {
  const socket = createConnection(first);
  socket.setTimeout(22000, () => socket.destroy(new Error("Supervisor did not respond.")));
  try {
    socket.write(JSON.stringify({ name, input }) + "\n");
    for await (const line of createInterface({ input: socket })) {
      const result = JSON.parse(line);
      if (result.error) throw new Error(result.error);
      return result.value;
    }
    throw new Error("Disconnected from supervisor.");
  } finally { socket.destroy(); }
}

async function hook(root, event) {
  try {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    if (raw.agent_id || raw.agent_type) throw new Error("Nested agents are unavailable.");
    const input = { event, session_id: raw.session_id, turn_id: raw.turn_id, tool_use_id: raw.tool_use_id,
      source: raw.session_start_kind ?? raw.source };
    if (event === "pre-tool-use") {
      // Self paths are filtered using the authoritative host wiki config.
      const paths = { decisionsDir: "", wikiDir: "", stateDir: "" };
      input.paths = changePaths({ root, config: { paths } }, raw);
    }
    if (event === "post-tool-batch") {
      input.tool_calls = (raw.tool_calls ?? []).map(({ tool_use_id, tool_response }) => {
        const text = Array.isArray(tool_response)
          ? tool_response.filter(b => b?.type === "text").map(b => b.text).join("") : tool_response;
        return { tool_use_id, tool_response: typeof text === "string" ? text.slice(-60000) : "" };
      });
    }
    const output = await request("hook", input);
    if (output) send(output);
  } catch (error) {
    if (event === "pre-tool-use") return send(deny(error));
    throw error;
  }
}

export function identity(host) {
  const root = "/Users/Shared/sv-" + host;
  const user = userInfo().username;
  if (process.env.SV_NO_SANDBOX || process.env.UNICOMPLEX_HUB_TOKEN || process.env.UNICOMPLEX_HUB_TOKEN_FILE ||
      user !== "sandvault-" + host || process.env.SV_HOST_USER !== host || process.env.SV_PROFILE !== "default" ||
      process.env.SV_WORKSPACE !== root || realpathSync(process.cwd()) !== root) {
    throw new Error("Unexpected SandVault account, profile or working directory.");
  }
  // Both directories must be denied by the macOS profile. No contents are
  // read. A missing directory or ordinary Unix permission failure isn't proof.
  for (const dir of ["/Volumes", "/Users/" + host]) {
    try { opendirSync(dir).closeSync(); }
    catch (error) { if (error.code === "EPERM") continue; }
    throw new Error("SandVault profile restrictions could not be verified.");
  }
  return { user, profile: "default", root, sandboxed: true };
}

export function checkout({ root }, project, id, base, action) {
  const dir = join(root, "unicomplex", project);
  const bare = join(dir, "repo.git");
  const tree = join(dir, "trees", id);
  const branch = "unicomplex/" + id;
  const git = (cwd, ...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (action === "reuse" && !existsSync(tree)) {
    if (!existsSync(bare)) return { cached: false };
    try { git(bare, "cat-file", "-e", base + "^{commit}"); }
    catch { return { cached: false }; }
    git(bare, "worktree", "add", "-q", "-b", branch, tree, base);
  }
  if (action === "create") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(bare)) git(dir, "init", "--bare", "-q", bare);
    const bundle = join(dir, id + ".bundle");
    try {
      // Read a bundle from the supervisor, never a host path or remote.
      const fd = openSync(bundle, "wx", 0o600);
      try { execFileSync("/bin/cat", [], { stdio: [0, fd, "ignore"] }); }
      finally { closeSync(fd); }
      git(bare, "bundle", "verify", bundle);
      git(bare, "fetch", "--no-tags", "--no-write-fetch-head", bundle, "HEAD:refs/heads/" + branch);
      if (!existsSync(tree)) git(bare, "worktree", "add", "-q", tree, branch);
    } finally { rmSync(bundle, { force: true }); }
  }
  if (realpathSync(tree) !== tree || git(tree, "rev-parse", "--show-toplevel") !== tree ||
      git(tree, "branch", "--show-current") !== branch || git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir") !== bare) {
    throw new Error("Worker checkout or branch mismatch.");
  }
  const head = git(tree, "rev-parse", "HEAD");
  git(tree, "merge-base", "--is-ancestor", base, head);
  const dirty = !!git(tree, "status", "--porcelain");
  if (["create", "reuse"].includes(action) && (head !== base || dirty)) throw new Error("Expected a clean checkout at the supervisor commit.");
  return { cwd: tree, head, dirty };
}

// Every attempt returned by this private guest branch must be independently
// reviewable against the original assignment. Pin each snapshot permanently
// before replacing the tip. Never rewrite an unrelated or shared branch.
export function snapshot(cwd, id, base, { edits, writeScopes, lastSnapshot }) {
  const git = (...args) => execFileSync("/usr/bin/git", ["--literal-pathspecs", ...args], { cwd, encoding: "utf8" });
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{40}$/.test(base) ||
      git("symbolic-ref", "HEAD").trim() !== "refs/heads/unicomplex/" + id) {
    throw new Error("Expected the assigned private worker branch.");
  }
  const head = git("rev-parse", "--verify", "HEAD").trim();
  const ref = hash => "refs/unicomplex/attempts/" + id + "/" + hash;
  const retry = head !== base;
  if (retry) {
    const pinned = git("for-each-ref", "--format=%(objectname)", ref(head)).trim();
    // An older supervisor recorded the returned HEAD but did not create
    // an attempt ref. Adopt exactly that one from its private journal.
    if (git("show", "-s", "--format=%P", head).trim() !== base ||
        (pinned !== head && (pinned || lastSnapshot !== head))) {
      throw new Error("The private branch contains a commit outside the supervisor's attempts.");
    }
    if (!pinned) git("update-ref", ref(head), head, "");
  }
  const files = [...git("diff", "--no-renames", "--name-only", "-z", "HEAD").split("\0"),
    ...git("ls-files", "--others", "--exclude-standard", "-z").split("\0")].filter(Boolean);
  for (const file of files) {
    if (!inScope(path.parse(file), writeScopes) || !edits.includes(file)) {
      throw new Error("Unreviewed file in guest checkout. " + file);
    }
  }
  if (files.length) {
    git("add", "-A", "--", ...files);
    if (git("rev-parse", "--verify", "HEAD").trim() !== head) throw new Error("Worker branch changed during review.");
    git("-c", "user.name=Unicomplex worker", "-c", "user.email=worker@unicomplex.invalid",
      "commit", ...(retry ? ["--amend", "--allow-empty"] : []), "-qm", "Return SandVault worker changes for review");
    const next = git("rev-parse", "--verify", "HEAD").trim();
    if (git("show", "-s", "--format=%P", next).trim() !== base) throw new Error("Unexpected snapshot parent.");
    git("update-ref", ref(next), next);
    if (git("rev-parse", "--verify", ref(next)).trim() !== next) throw new Error("Incomplete worker snapshot.");
  }
}

// This socket exists inside the guest for one turn. Only the supervisor's
// stdin/stdout pipe crosses accounts. EOF tears down the whole client group.
async function run(cwd, clientCommand, codexSession) {
  const lines = createInterface({ input: process.stdin });
  const dir = mkdtempSync("/tmp/uc-worker-");
  const socket = join(dir, "rpc");
  const waiting = new Map();
  let child, ended = false;
  const cancel = () => {
    ended = true;
    if (child?.pid && child.exitCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      setTimeout(() => {
        if (child.exitCode === null) try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }, 3000).unref();
    }
  };
  process.once("SIGTERM", cancel);
  lines.on("close", cancel);
  const server = createServer(client => {
    client.on("error", () => client.destroy());
    const id = randomUUID();
    client.on("close", () => waiting.delete(id));
    createInterface({ input: client }).once("line", line => {
      if (line.length > 2_000_000) return client.destroy();
      try {
        const { name, input } = JSON.parse(line);
        waiting.set(id, client);
        send({ type: "request", id, name, input });
      } catch { client.destroy(); }
    });
  });
  try {
    server.listen(socket);
    await once(server, "listening");
    if (ended) throw new Error("Supervisor closed.");
    const config = await new Promise((resolve, reject) => {
      lines.once("line", line => resolve(JSON.parse(line)));
      lines.once("close", () => reject(new Error("Supervisor closed.")));
    });
    lines.on("line", line => {
      const reply = JSON.parse(line);
      if (reply.cancel) return cancel();
      waiting.get(reply.id)?.end(line + "\n");
      waiting.delete(reply.id);
    });
    const { client, session, resume, prompt, readOnly } = config;
    const { bin, args, config: codex } = await clientCommand({ client, session, resume, readOnly, cwd, script: process.argv[1], socket });
    if (ended) throw new Error("Worker stopped.");
    child = spawn(bin, args, { cwd, detached: true, env: { ...process.env, PWD: cwd, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
    const closed = once(child, "close");
    let result = { complete: false, tools: 0, modelTurns: 0 };
    let diagnostics = "";
    child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-600); });
    child.stdin.on("error", () => {});
    if (client === "codex") {
      result = await codexSession(child, cwd, codex, config);
      child.stdin.end();
    } else {
      child.stdin.end(prompt);
      for await (const line of createInterface({ input: child.stdout })) observeClaude(JSON.parse(line), result);
    }
    const [code] = await closed;
    if (code !== 0 || !result.complete || ended) {
      throw new Error(ended ? "Worker stopped." : client + " did not finish. " + (result.failure || diagnostics || result.answer || code));
    }
    send({ type: "result", session: result.session, model: result.model, usage: result.usage, answer: result.answer,
      tools: result.tools, modelTurns: result.modelTurns });
  } finally {
    cancel();
    for (const client of waiting.values()) client.destroy();
    server.close();
    lines.close();
    process.stdin.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function guestMain(clientCommand, codexSession) {
  if (mode === "deny-write") return send(deny(new Error("Read-only investigation. Use read_source.")));
  if (mode === "hook") return hook(second, third);
  if (mode === "mcp") return serve("unicomplex_worker", workerTools, request);
  const who = identity(first);
  if (mode === "probe") return send({ ...who, client: second, version: checkAuth(second) });
  const work = checkout(who, second, third, fourth, mode);
  if (mode === "snapshot") {
    snapshot(work.cwd, third, fourth, JSON.parse(readFileSync(0, "utf8")));
    return send({ ...who, ...checkout(who, second, third, fourth, false) });
  }
  if (mode === "run") return run(work.cwd, clientCommand, codexSession);
  if (mode === "export") {
    if (work.dirty || work.head === fourth || work.head !== fifth) throw new Error("Expected committed, unchanged worker HEAD.");
    execFileSync("/usr/bin/git", ["bundle", "create", "-", fourth + "..HEAD"], { cwd: work.cwd, stdio: ["ignore", 1, "pipe"] });
    return;
  }
  send({ ...who, ...work });
}
