// Re-exercise approved applications under the existing default SandVault guest.
// The host chooses every argv. No shell, caller path, caller environment,
// caller transcript, reviewer token or private state enters the guest.
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { exportTree } from "./snapshot.mjs";

function runGuest() {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const [host, client, worker, signer] = process.argv.slice(1);
  const env = process.env;
  const root = "/Users/Shared/sv-" + host;
  if (env.SV_NO_SANDBOX || env.SV_HOST_USER !== host || env.SV_WORKSPACE !== root ||
      env.SV_PROFILE !== "default" || fs.realpathSync(process.cwd()) !== root ||
      os.userInfo().username !== "sandvault-" + host || !process.getuid() ||
      String(process.getuid()) !== worker || [client, signer].includes(String(process.getuid()))) throw new Error("Invalid application sandbox.");
  const { files, args } = JSON.parse(fs.readFileSync(0, "utf8"));
  const cwd = fs.mkdtempSync(path.join(root, "observe-"));
  try {
    for (const { name, mode, data } of files) {
      const file = path.resolve(cwd, name);
      if (!file.startsWith(cwd + "/")) throw new Error("Unsafe application path.");
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (fs.realpathSync(parent) !== parent) throw new Error("Linked application directory.");
      fs.writeFileSync(file, Buffer.from(data, "base64"), { mode, flag: "wx" });
    }
    let result;
    try {
      result = execFileSync(args[0], args.slice(1), { cwd, killSignal: "SIGKILL", timeout: 30000,
        maxBuffer: 64000, env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", LANG: "en_US.UTF-8" },
        stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: error.code === "ETIMEDOUT" ? "timeout" : "failed" }));
      return;
    }
    process.stdout.write(JSON.stringify({ uid: process.getuid(), stdout: result.toString("base64") }));
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

export function entryPoint(args) {
  return args[0].startsWith("./") ? args[0].slice(2) : args[1];
}

// This function accepts only the public application input. Keep the
// comparison, expected outputs, example roles and review on the host.
export function runApplication(policy, files, args) {
  const { username, homedir, uid } = userInfo();
  if (process.platform !== "darwin" || !uid || uid !== policy.clientUid || username.startsWith("sandvault-") ||
      !/^[a-zA-Z0-9._-]+$/.test(username) || !policy.applications.some(approved => equal(args, approved)) ||
      ![uid, policy.verifierUid, policy.guestUid].every(id => Number.isSafeInteger(id) && id > 0) ||
      new Set([uid, policy.verifierUid, policy.guestUid]).size !== 3) {
    throw new Error("Independent direct use is not configured for this application.");
  }
  const entry = entryPoint(args);
  const data = files.find(file => file.name === entry)?.data;
  if (!data) throw new Error("Missing application source.");
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(data, "base64"));
  if (source.length > 65536) throw new Error("Oversize application source.");
  const root = "/Users/Shared/sv-" + username;
  const bytes = execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build",
    "shell", root, "--", "/opt/homebrew/bin/node", "-e", "(" + String(runGuest) + ")()",
    username, String(policy.clientUid), String(policy.guestUid), String(policy.verifierUid)], {
    env: { HOME: homedir, USER: username, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
    input: JSON.stringify({ files, args }), timeout: 40000, killSignal: "SIGKILL", maxBuffer: 128000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const result = JSON.parse(bytes);
  if (result.error === "timeout") throw Object.assign(new Error("Application timed out."), { code: "ETIMEDOUT" });
  if (!Number.isSafeInteger(result.uid) || result.uid <= 0 || result.uid !== policy.guestUid ||
      [uid, policy.verifierUid].includes(result.uid)) {
    throw new Error("Unverified application identity.");
  }
  const stdout = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(result.stdout, "base64"));
  return { entry, source, args, stdout, uid: result.uid };
}

export function exercise(policy, snapshot) {
  if (!policy.applications.length) throw new Error("No approved application for this project.");
  const files = exportTree(snapshot.dir, snapshot.tree);
  return policy.applications.map(args => {
    const app = runApplication(policy, files, args);
    if (!app.stdout.trim()) throw new Error("Empty application result.");
    return { ...app, tree: snapshot.tree };
  });
}
