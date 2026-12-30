// Re-exercise approved applications under the existing default SandVault guest.
// The host chooses every argv. No shell, caller path, caller environment,
// caller transcript, reviewer token or private state enters the guest.
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { readTree, fileRequest } from "../acceptance/files.mjs";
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
    const result = execFileSync(args[0], args.slice(1), { cwd, killSignal: "SIGKILL", timeout: 30000,
      maxBuffer: 64000, env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", LANG: "en_US.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"] });
    process.stdout.write(JSON.stringify({ uid: process.getuid(), stdout: result.toString("base64") }));
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

export function exercise(policy, snapshot) {
  const { username, homedir, uid } = userInfo();
  if (process.platform !== "darwin" || !uid || username.startsWith("sandvault-") ||
      !/^[a-zA-Z0-9._-]+$/.test(username) || !policy.applications.length) {
    throw new Error("Independent direct use is not configured for this application.");
  }
  const root = "/Users/Shared/sv-" + username;
  const files = exportTree(snapshot.dir, snapshot.tree);
  return policy.applications.map(args => {
    const entry = args[0].startsWith("./") ? args[0].slice(2) : args[1];
    const source = readTree(snapshot.dir, snapshot.tree, entry);
    if (!source || source.length > 65536) throw new Error("Missing or oversize application source.");
    const bytes = execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build",
      "shell", root, "--", "/opt/homebrew/bin/node", "-e", "(" + String(runGuest) + ")()",
      username, String(policy.clientUid), String(policy.guestUid), String(policy.verifierUid)], {
      env: { HOME: homedir, USER: username, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
      input: JSON.stringify({ files, args }), timeout: 40000, killSignal: "SIGKILL", maxBuffer: 128000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const result = JSON.parse(bytes);
    if (!Number.isSafeInteger(result.uid) || result.uid <= 0 || result.uid !== policy.guestUid ||
        [uid, policy.verifierUid].includes(result.uid)) {
      throw new Error("Unverified application identity.");
    }
    const stdout = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(result.stdout, "base64"));
    if (!stdout.trim()) throw new Error("Empty application result.");
    return { entry, source, args, stdout, uid: result.uid, tree: snapshot.tree };
  });
}

export function measureManaged(policy, snapshot) {
  const { checks } = fileRequest(policy.managedSource);
  if (!checks.length) throw new Error("Empty managed requirement.");
  const facts = checks.filter(c => c.expected).map(check => {
    const actual = readTree(snapshot.dir, snapshot.tree, check.path);
    const expected = check.expected.slice(1).join("");
    if (actual !== expected) throw new Error("Independent readback failed.");
    return { method: check.method, destination: check.path, expected, actual, tree: snapshot.tree };
  });
  // Preserve every literal as a mandatory additional check. Free-form text
  // is never satisfied by the presence of a file or a worker's own report.
  if (facts.length < checks.length || policy.applications.length) facts.push(...exercise(policy, snapshot));
  return facts;
}
