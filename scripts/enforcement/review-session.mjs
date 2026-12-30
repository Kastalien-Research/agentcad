// Same SandVault identity checks and --no-build transport as workers/sandvault.
// Operator launches this once, outside any agent. Only this process owns the
// private pipe. No profile creation, credential cloning or fallback launch.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { buildSync } from "esbuild";
import { hostSigner } from "./seals.mjs";
import { publicAuthority, verified } from "../../plugins/unicomplex-impact/verifier.mjs";

async function bootstrap() {
  const { createHash } = await import("node:crypto");
  const { createInterface } = await import("node:readline");
  const input = createInterface({ input: process.stdin });
  let guest;
  for await (const line of input) {
    try {
      const query = JSON.parse(line);
      if (!guest) {
        const bytes = Buffer.from(query.code, "base64");
        if (createHash("sha256").update(bytes).digest("hex") !== process.argv[1]) throw new Error("Invalid reviewer bundle.");
        const { reviewGuest } = await import("data:text/javascript;base64," + bytes.toString("base64"));
        guest = await reviewGuest(query.start);
        console.log(JSON.stringify({ descriptor: guest.descriptor, publication: guest.publication }));
        continue;
      }
      console.log(JSON.stringify({ reply: await guest.respond(query) }));
    } catch {
      console.log(JSON.stringify({ error: "Reviewer refused the operation. Check the dedicated profile and its native logins." }));
      if (!guest) break;
    }
  }
}

export function account(name) {
  const uid = Number(execFileSync("/usr/bin/id", ["-u", name],
    { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 3000 }));
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("Expected an existing non-root SandVault account.");
  return uid;
}

export function reviewIdentity() {
  const { username: host, uid: clientUid, homedir } = userInfo();
  if (!clientUid || host.startsWith("sandvault-") || !/^[a-zA-Z0-9._-]+$/.test(host)) {
    throw new Error("Run from the non-root operator's account.");
  }
  const guestUid = account("sandvault-" + host);
  let verifierUid;
  try { verifierUid = account("sandvault-" + host + "-review"); }
  catch { throw new Error("Missing SandVault review profile. No account created. No fallback to the host or default worker."); }
  if (new Set([clientUid, guestUid, verifierUid]).size !== 3) throw new Error("Profiles must be distinct.");
  const root = "/Users/Shared/sv-" + host + "-review";
  if (realpathSync(root) !== root) throw new Error("Unexpected review workspace.");
  return { host, homedir, clientUid, guestUid, verifierUid, root };
}

export async function reviewSession(policy, socket) {
  const { host, homedir, clientUid, guestUid, verifierUid, root } = reviewIdentity();
  if (clientUid !== policy.clientUid || guestUid !== policy.guestUid) throw new Error("Unexpected host or worker account.");
  const code = Buffer.from(buildSync({ entryPoints: [join(import.meta.dirname, "review-guest.mjs")],
    platform: "node", target: "node24", format: "esm", write: false, bundle: true }).outputFiles[0].contents);
  const proc = spawn("/opt/homebrew/bin/sv", ["--profile", "review", "--no-build", "shell", root, "--",
    "/opt/homebrew/bin/node", "--disable-sigusr1", "--input-type=module", "-e",
    "await (" + String(bootstrap) + ")()", createHash("sha256").update(code).digest("hex")], {
    stdio: ["pipe", "pipe", "inherit"], env: { HOME: homedir, USER: host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  const lines = createInterface({ input: proc.stdout });
  let disconnected;
  const lost = new Promise(resolve => { disconnected = resolve; });
  let pending, stopped = false;
  function close() {
    if (stopped) return;
    stopped = true;
    disconnected();
    pending?.reject(new Error("Review profile disconnected. No approval issued."));
    pending = null;
    proc.stdin.end();
    lines.close();
    if (proc.exitCode === null) proc.kill("SIGTERM");
  }
  proc.once("error", close);
  proc.stdout.once("error", close);
  proc.once("close", close);
  proc.stdin.once("error", close);
  lines.on("line", line => {
    if (!pending || Buffer.byteLength(line) > 1024 * 1024) return close();
    const call = pending;
    pending = null;
    try {
      const result = JSON.parse(line);
      if (result.error) throw new Error(result.error);
      call.resolve(result);
    } catch (error) { call.reject(error); }
  });
  async function exchange(q, timeout) {
    if (stopped || pending) throw new Error("No available private review session.");
    const timer = setTimeout(close, timeout);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        proc.stdin.write(JSON.stringify(q) + "\n");
      });
    } finally { clearTimeout(timer); }
  }
  try {
    const managed = !!policy.managedSource;
    const signer = await hostSigner({ clientUid, guestUid, verifierUid, families: policy.families,
      managedState: managed ? dirname(socket) : undefined },
      async (provider, prompt, schema) => {
        const challenge = randomUUID();
        const { reply } = await exchange({ method: "review", challenge, provider, prompt, schema }, 205000);
        if (reply?.challenge !== challenge || reply.provider !== provider) throw new Error("Wrong review response.");
        return reply.result;
      });
    const { publication, descriptor } = await exchange({ code: code.toString("base64"),
      start: { host, clientUid, guestUid, socket, managed, publicKey: signer.publicKey } }, 30000);
    const { pub, socket: savedSocket, managed: savedMode } = publicAuthority(publication);
    if (dirname(dirname(publication)) !== root || descriptor.socket !== socket || savedSocket !== socket ||
        savedMode !== managed || descriptor.publicKey !== signer.publicKey ||
        descriptor.verifierUid !== verifierUid || descriptor.guestUid !== guestUid ||
        descriptor.publicKey !== pub.export({ type: "spki", format: "der" }).toString("hex")) {
      throw new Error("Unexpected reviewer process or public key.");
    }
    return { close, lost, pub, verifierUid, publication, async request(q) {
      if (stopped) throw new Error("Independent reviewer disconnected.");
      const reply = await signer.respond(q);
      if (stopped) throw new Error("Independent reviewer disconnected.");
      verified(pub, q.method === "inspect" ? reply.receipt : reply);
      return reply;
    } };
  } catch (error) { close(); throw error; }
}
