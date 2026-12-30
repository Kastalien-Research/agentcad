// Bundled by the host. Runs as SandVault's user, including the native
// clients, their hooks, the stdio MCP adapter and every Git worktree action.
import * as fs from "node:fs";
import { linkPackages } from "./package-link.mjs";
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
import { historyReasons, installWorkerHistory, protectWorkerHistory } from "./history.mjs";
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
      try { protectWorkerHistory(raw); }
      catch (error) {
        // Only the category crosses accounts. A missing or compromised
        // supervisor response can never turn a local refusal into a permit.
        const historyHold = error.message === historyReasons.restore ? "restore" : "history";
        try { await request("hook", { ...input, historyHold }); } catch { /* still deny locally */ }
        return send(deny(error));
      }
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
  if (action === "run") installWorkerHistory(tree, bare);
  const head = git(tree, "rev-parse", "HEAD");
  git(tree, "merge-base", "--is-ancestor", base, head);
  const dirty = !!git(tree, "status", "--porcelain");
  if (["create", "reuse"].includes(action) && (head !== base || dirty)) throw new Error("Expected a clean checkout at the supervisor commit.");
  return { cwd: tree, head, dirty };
}

// Only an assigned private checkout can be collected. Preserve all prior
// commits and a partially staged index. Return one complete change relative
// to the pinned base, even if the worker accidentally made its own commits.
export function snapshot(cwd, id, base, { edits, writeScopes, lastSnapshot }) {
  const run = (args, options) => execFileSync("/usr/bin/git", ["--no-replace-objects", "--literal-pathspecs", ...args],
    { cwd, encoding: "utf8", timeout: 20000, stdio: ["pipe", "pipe", "pipe"], ...options });
  const git = (...args) => run(args);
  const branch = "refs/heads/unicomplex/" + id;
  const assigned = () => git("symbolic-ref", "HEAD").trim() === branch;
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{40}$/.test(base) || !assigned()) {
    throw new Error("Expected the assigned private worker branch.");
  }
  const head = git("rev-parse", "--verify", "HEAD").trim();
  const ref = (kind, hash) => "refs/unicomplex/" + kind + "/" + id + "/" + hash;
  const range = base + ".." + head;
  if (head !== base) {
    git("merge-base", "--is-ancestor", base, head);
    if (git("rev-list", "--merges", range)) throw new Error("Worker history must be linear.");
  }
  const split = data => data.split("\0").filter(Boolean);
  const names = ["--no-renames", "--no-ext-diff", "--no-textconv", "--name-only", "-z"];
  const files = [...new Set([...split(git("diff", ...names, head)),
    ...split(git("ls-files", "--others", "--exclude-standard", "-z"))])];
  const staged = split(git("diff", "--cached", ...names, head));
  const committed = head === base ? [] : split(git("log", "--format=", ...names, range));
  for (const file of new Set([...files, ...staged, ...committed])) {
    if (!inScope(path.parse(file), writeScopes) || !edits.includes(file)) {
      throw new Error("Unreviewed file in guest checkout. " + file);
    }
  }
  const pinned = hash => git("for-each-ref", "--format=%(objectname)", ref("attempts", hash)).trim() === hash;
  const known = head !== base && pinned(head) && git("show", "-s", "--format=%P", head).trim() === base;
  if (!files.length && !staged.length && (head === base || known)) return;
  const original = git("write-tree").trim();
  const dir = mkdtempSync("/tmp/uc-snapshot-");
  let tree;
  try {
    // Nothing in the checkout or original index changes while we prepare.
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    run(["read-tree", head], { env });
    if (files.length) run(["add", "-A", "--", ...files], { env });
    tree = run(["write-tree"], { env }).trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const oldTree = git("rev-parse", head + "^{tree}").trim();
  const next = known && tree === oldTree ? head :
    git("-c", "user.name=Unicomplex worker", "-c", "user.email=worker@unicomplex.invalid",
      "commit-tree", tree, "-p", base, "-m", "Return SandVault worker changes for review").trim();
  const updates = [];
  const pin = (kind, hash) => {
    const name = ref(kind, hash);
    const previous = git("for-each-ref", "--format=%(objectname)", name).trim();
    if (previous && previous !== hash) throw new Error("Unexpected private worker ref.");
    updates.push(previous ? "update " + name + " " + hash + " " + hash : "create " + name + " " + hash);
  };
  if (!known && head !== base && next !== head) {
    pin(lastSnapshot === head ? "attempts" : "recovered", head);
  }
  if (original !== tree && original !== oldTree) pin("index", original);
  pin("attempts", next);
  updates.push("update " + branch + " " + next + " " + head);
  if (!assigned() || git("write-tree").trim() !== original) throw new Error("Worker index changed during review.");
  run(["update-ref", "--stdin"], { input: updates.join("\n") + "\n" });
  if (!assigned() || git("rev-parse", "HEAD").trim() !== next || !pinned(next) ||
      git("show", "-s", "--format=%P", next).trim() !== base) throw new Error("Incomplete worker snapshot.");
  if (git("write-tree").trim() !== original) throw new Error("Worker index changed after collection.");
  if (tree !== original) git("read-tree", tree);
}

// This socket exists inside the guest for one turn. Only the supervisor's
// stdin/stdout pipe crosses accounts. EOF tears down the whole client group.
async function run(cwd, clientCommand, codexSession) {
  const lines = createInterface({ input: process.stdin });
  const dir = mkdtempSync("/tmp/uc-worker-");
  const socket = join(dir, "rpc");
  const waiting = new Map();
  let child, packages, ended = false;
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
    packages = linkPackages(fs, cwd, config.modules, true);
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
    packages?.(true);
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
