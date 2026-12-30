import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { buildSync } from "esbuild";
import { z } from "zod";
import { workerHistory } from "./worker-history.mjs";

const host = userInfo().username;
const root = "/Users/Shared/sv-" + host;
const guest = "sandvault-" + host;
const sv = "/opt/homebrew/bin/sv";
const node = "/opt/homebrew/bin/node";
const options = {
  env: { HOME: homedir(), USER: host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
};
function args(...argv) {
  if (!/^[a-zA-Z0-9._-]+$/.test(host) || host.startsWith("sandvault-") || host === "root") {
    throw new Error("Run the supervisor as the logged-in host user.");
  }
  return ["--profile", "default", "--no-build", "shell", root, "--", node, ...argv];
}

// Read no project files until a fresh, authenticated guest probe succeeds.
// The bundle includes the MCP SDK and the same target resolver as the wiki.
function install(entry) {
  const bytes = buildSync({ entryPoints: [entry],
    write: false, platform: "node", target: "node22", bundle: true, format: "cjs" }).outputFiles[0].contents;
  const hash = createHash("sha256").update(bytes).digest("hex");
  const file = join(root, "unicomplex", hash + ".cjs");
  const bootstrap = [
    'const fs=require("node:fs"),crypto=require("node:crypto"),[host,file,hash]=process.argv.slice(1)',
    'const root="/Users/Shared/sv-"+host',
    'if(process.env.SV_NO_SANDBOX||require("node:os").userInfo().username!=="sandvault-"+host||process.env.SV_HOST_USER!==host||process.env.SV_PROFILE!=="default"||process.env.SV_WORKSPACE!==root||fs.realpathSync(process.cwd())!==root)throw Error("Wrong guest")',
    'const bytes=fs.readFileSync(0)',
    'if(crypto.createHash("sha256").update(bytes).digest("hex")!==hash)throw Error("Incomplete worker adapter")',
    'fs.mkdirSync("unicomplex",{recursive:true,mode:0o700})',
    'if(fs.realpathSync("unicomplex")!==root+"/unicomplex")throw Error("Wrong guest directory")',
    'const temp=file+"."+crypto.randomUUID()',
    'fs.writeFileSync(temp,bytes,{mode:0o600,flag:"wx"})',
    'fs.renameSync(temp,file)',
  ].join(";");
  execFileSync(sv, args("-e", bootstrap, host, file, hash), { ...options, input: bytes, timeout: 30000 });
  return file;
}

export function verifyIdentity(data) {
  if (data.user !== guest || data.root !== root || data.profile !== "default" || data.sandboxed !== true) {
    throw new Error("Unverified SandVault identity. No host fallback.");
  }
  return data;
}

const reply = z.object({ type: z.literal("result"), session: z.string().uuid(),
  model: z.string().max(256).optional(),
  usage: z.object({ input: z.number().int().nonnegative(), cached: z.number().int().nonnegative(),
    output: z.number().int().nonnegative() }).strict().optional(),
  tools: z.number().int().nonnegative(), modelTurns: z.number().int().nonnegative(),
  answer: z.string().max(12000).optional() }).strict();

export function sandvault() {
  return guestProgram(join(import.meta.dirname, "managed-guest.mjs")).transport;
}

// Host code selects the bundle at build time, before any project input.
export function guestProgram(entry) {
  const script = install(entry);
  const command = (mode, w, ...extra) => args(script, mode, host, z.string().uuid().parse(w.teamRunId),
    z.string().uuid().parse(w.id), z.string().regex(/^[0-9a-f]{40}$/).parse(w.base), ...extra);
  function probe(client) {
    const output = execFileSync(sv, args(script, "probe", host, client), { ...options, timeout: 30000 });
    const result = verifyIdentity(JSON.parse(output));
    if (result.client !== client || !result.version) throw new Error("Guest client not ready.");
    return result;
  }

  async function transfer(argv, stream, upload) {
    const proc = spawn(sv, argv, { ...options, timeout: 120000 });
    let output = "", error = "";
    proc.stderr.on("data", d => { error = (error + d).slice(-1000); });
    if (upload) proc.stdout.on("data", d => { output += d; });
    else proc.stdin.end();
    try {
      const [[code]] = await Promise.all([once(proc, "close"),
        upload ? pipeline(stream, proc.stdin) : pipeline(proc.stdout, stream)]);
      if (code !== 0) throw new Error("SandVault Git transfer failed. " + error);
      if (upload) return verifyIdentity(JSON.parse(output));
    } catch (e) { proc.kill(); throw e; }
  }

  async function prepare(w) {
    if (w.checkout) {
      const result = verifyIdentity(JSON.parse(execFileSync(sv, command("check", w), { ...options, timeout: 30000 })));
      if (result.cwd !== w.checkout) throw new Error("Guest worktree moved.");
      return result;
    }
    function verifyCheckout(result) {
      if (result.head !== w.base || result.dirty ||
          result.cwd !== join(root, "unicomplex", w.teamRunId, "trees", w.id)) {
        throw new Error("Unverified guest worktree.");
      }
      return result;
    }
    const cached = verifyIdentity(JSON.parse(execFileSync(sv, command("reuse", w), { ...options, timeout: 30000 })));
    if (cached.cached !== false) return verifyCheckout(cached);
    const dir = mkdtempSync(join(tmpdir(), "uc-send-"));
    try {
      const file = join(dir, "head.bundle");
      execFileSync("git", ["bundle", "create", file, "HEAD"], { cwd: w.cwd, timeout: 120000 });
      if (execFileSync("git", ["bundle", "list-heads", file], { cwd: w.cwd, encoding: "utf8" }).trim() !== w.base + " HEAD") {
        throw new Error("Host HEAD changed while preparing this worker. Launch again at the new commit.");
      }
      return verifyCheckout(await transfer(command("create", w), createReadStream(file), true));
    } finally { rmSync(dir, { force: true, recursive: true }); }
  }

  async function run(w, prompt, bridge, signal) {
    signal.throwIfAborted();
    const history = entry === join(import.meta.dirname, "managed-guest.mjs") ? workerHistory(w) : undefined;
    const proc = spawn(sv, command("run", w), options);
    const closed = once(proc, "close");
    const lines = createInterface({ input: proc.stdout });
    let error = "", result;
    proc.stderr.on("data", d => { error = (error + d).slice(-1200); });
    proc.stdin.on("error", () => {});
    const write = msg => proc.stdin.write(JSON.stringify(msg) + "\n");
    const cancel = () => {
      write({ cancel: true });
      proc.stdin.end();
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 6000).unref();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      write({ prompt, client: w.client, resume: !!w.session, session: w.session ?? w.id });
      for await (const line of lines) {
        if (line.length > 2_100_000) throw new Error("Oversized worker message.");
        const message = JSON.parse(line);
        if (history && ["event_bytes", "event_end"].includes(message.type)) {
          history.accept(message);
          continue;
        }
        if (signal.aborted) continue;
        if (message.type === "request" && typeof message.id === "string") {
          const { id, name, input } = message;
          try {
            const value = await bridge(name, input);
            if (name === "hook" && input?.event === "session-start") history?.bind();
            write({ id, value });
          } catch (e) { write({ id, error: e.message.slice(0, 1000) }); }
        } else result = reply.parse(message);
      }
      const [code] = await closed;
      signal.throwIfAborted();
      if (code !== 0 || !result) throw new Error("Worker failed. " + error);
      history?.requireComplete();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (proc.exitCode === null && !proc.killed) cancel();
      lines.close();
      history?.close();
    }
  }
  function invoke(mode, w, data) {
    const input = JSON.stringify(data);
    return verifyIdentity(JSON.parse(execFileSync(sv, command(mode, w), { ...options, input, timeout: 30000 })));
  }
  function snapshot(w) {
    return invoke("snapshot", w, { edits: w.edits ?? [], writeScopes: w.writeScopes });
  }
  const transport = { probe, prepare, run, snapshot, exportBundle: (w, head, file) =>
    transfer(command("export", w, head), createWriteStream(file, { mode: 0o600, flags: "wx" }), false) };
  return { invoke, transport };
}
