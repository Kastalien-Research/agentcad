// Evaluation-only guest adapter. The hidden graph, solution and tests are
// deliberately absent from this bundle.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { observeClaude } from "../../../scripts/workers/clients.mjs";
import { checkout, guestMain, identity } from "../../../scripts/workers/guest.mjs";
import { dispose, plainCodex, plainCommand, regular } from "../control.mjs";
import { claudeUsage, effort, models } from "./meter.mjs";

const send = input => process.stdout.write(JSON.stringify({ type: "request", id: randomUUID(), name: "meter", input }) + "\n");

async function command(options) {
  assert(!options.resume);
  const client = options.client;
  const model = models[client];
  const cli = await plainCommand(options, ['model="' + model + '"', 'model_reasoning_effort="' + effort + '"']);
  if (client === "claude") cli.args.push("--no-session-persistence", "--model", model, "--effort", effort);
  return cli;
}

function codex(child, cwd, config, job) {
  return plainCodex(child, cwd, config, job, {
    effort, ephemeral: true,
    onThread(session, model, setting) {
      assert.equal(model, models.codex);
      assert.equal(setting, effort);
      send({ type: "binding", session, model, effort });
    },
    onUsage(usage) { send({ type: "request", usage }); },
  });
}

function claude(event, result) {
  observeClaude(event, result);
  if (event.type === "system" && event.subtype === "init") {
    assert.equal(result.model, models.claude);
    send({ type: "binding", session: result.session, model: result.model, effort });
  }
  if (event.type === "assistant" && event.message.usage) {
    assert.equal(event.message.model, models.claude);
    send({ type: "request", id: event.message.id, usage: claudeUsage(event.message.usage) });
  }
  if (event.type === "result" && event.usage) {
    send({ type: "total", usage: claudeUsage(event.usage), estimated: event.total_cost_usd });
  }
}

function inspect(cwd, files) {
  const changes = {};
  const remaining = new Set(Object.keys(files));
  function visit(prefix) {
    for (const item of readdirSync(join(cwd, prefix), { withFileTypes: true })) {
      const path = prefix + item.name;
      if (path === ".git") continue;
      if (!prefix && item.isDirectory() && ["work", "sources"].includes(path)) {
        if (!visit(path + "/")) return false;
        continue;
      }
      if (!remaining.delete(path) || !item.isFile()) return false;
      let contents;
      try { contents = regular(cwd, path); }
      catch { return false; }
      if (contents !== files[path]) {
        if (prefix !== "work/") return false;
        try { changes[path] = JSON.parse(contents); }
        catch { changes[path] = null; }
      }
    }
    return true;
  }
  return { withinScope: visit("") && !remaining.size, changes };
}

// Only inspect names, never read, copy or erase unrelated sessions.
function assertEphemeral(session, cwd) {
  assert.match(session, /^[a-f0-9-]{36}$/);
  const claude = join(homedir(), ".claude/projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const codex = join(homedir(), ".codex/sessions");
  for (const root of [claude, codex]) {
    if (!existsSync(root)) continue;
    assert(!readdirSync(root, { recursive: true }).some(name => name.includes(session)),
      "Found persistent history for an ephemeral session");
  }
}

// An ephemeral Codex thread is bound, then closed before turn/start.
// Claude validates the pinned CLI flags without running a prompt.
async function preflight(client, cwd, id) {
  const { bin, args } = await command({ client, cwd, session: id });
  if (client === "claude") {
    const help = execFileSync(bin, [...args, "--help"], { cwd, timeout: 15000, encoding: "utf8" });
    for (const flag of ["--no-session-persistence", "--effort", "--model"]) assert(help.includes(flag));
    return;
  }
  const done = new Error("Ready");
  const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: 15000 });
  child.stdin.on("error", () => {});
  let session;
  try {
    await plainCodex(child, cwd, undefined, { resume: false }, {
      ephemeral: true, onThread(thread, model, setting) {
        assert.equal(model, models.codex);
        assert.equal(setting, effort);
        session = thread;
        throw done;
      },
    });
  } catch (error) { if (error !== done) throw error; }
  finally { child.kill(); }
  assertEphemeral(session, cwd);
}

async function main() {
  const [mode, host, team, id, base] = process.argv.slice(2);
  if (!["inspect", "dispose", "preflight"].includes(mode)) return guestMain(command, codex, claude);
  const who = identity(host);
  const { cwd, head } = checkout(who, team, id, base, mode);
  const { files, session, client } = JSON.parse(readFileSync(0, "utf8"));
  let evidence;
  if (mode === "inspect") {
    evidence = inspect(cwd, files);
    evidence.withinScope &&= head === base;
    if (session) assertEphemeral(session, cwd);
  } else if (mode === "preflight") {
    await preflight(client, cwd, id);
    evidence = { model: models[client], effort };
  } else dispose(who, team, id, cwd);
  process.stdout.write(JSON.stringify({ ...who, evidence }) + "\n");
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
