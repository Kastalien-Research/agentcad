// Re-exercise approved applications under the existing default SandVault guest.
// The host chooses every argv. No shell, caller path, caller environment,
// caller transcript, reviewer token or private state enters the guest.
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { runner } from "../acceptance/runner.mjs";
import { readTree, digest } from "../acceptance/files.mjs";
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

// Application output can contain clocks or generated identifiers. Keep
// both complete readbacks locally. Show the point of divergence without
// returning an entire guest log as orchestrator context. Only the required
// checks decide whether the candidate actually qualifies.
export function compareApplications(before, after) {
  if (before.length !== after.length) throw new Error("Application set changed.");
  const differences = [];
  for (const [index, { stdout, ...context }] of after.entries()) {
    const { stdout: previous, ...original } = before[index];
    if (!equal(context, original)) throw new Error("Application identity, source, arguments or tree changed.");
    if (!previous?.trim() || !stdout?.trim()) throw new Error("Empty application readback.");
    if (previous === stdout) continue;
    let offset = 0;
    while (previous[offset] === stdout[offset]) offset++;
    const excerpt = text => ({ length: text.length, digest: digest(text),
      text: text.slice(Math.max(0, offset - 48), offset + 144) });
    differences.push({ entry: context.entry, index, offset,
      reviewed: excerpt(previous), current: excerpt(stdout) });
  }
  return { previousApplications: before, applications: after, differences };
}

// Repeat the real runner's complete measurement on a new database owned by
// the verifier. Neither caller-supplied trials nor an uploaded policy can
// establish eligibility. The independent run never ranks or accepts.
export function measureManaged(policy, snapshot, plan) {
  const state = mkdtempSync(join(policy.state, "qualification-"));
  let control;
  try {
    const request = join(state, "request.txt");
    writeFileSync(request, policy.managedSource, { flag: "wx", mode: 0o600 });
    const workers = new Map();
    control = runner({ cwd: snapshot.dir, state, teamRunId: policy.teamRunId, workspaceId: policy.workspaceId,
      sourceArgs: ["--request", request, digest(policy.managedSource)] }, workers);
    if (policy.managedChecks && !equal(policy.managedChecks, plan?.checks)) throw new Error("Operator controls differ.");
    if (plan?.checks) control.propose({ pin: control.pin, checks: plan.checks });
    if (!equal(control.measurementPlan(), plan)) throw new Error("Independent measurement plan differs.");
    const w = { id: randomUUID(), pin: control.pin, sourceId: control.sourceId, base: snapshot.base,
      reviewed: snapshot.tree, writeScopes: snapshot.changed };
    workers.set(w.id, w);
    if (!control.ready(w)) throw new Error("Independent controls did not qualify every check.");
    control.measure(w, { head: snapshot.tree });
    const facts = control.evidence(w);
    if (!facts?.length || facts.some(f => f.attempt !== w.attempt || f.pin !== w.pin || f.revision !== snapshot.tree)) {
      throw new Error("The independently measured tree is ineligible.");
    }
    if (policy.applications?.length) facts.push(...exercise(policy, snapshot));
    return facts;
  } finally {
    control?.close();
    rmSync(state, { recursive: true, force: true });
  }
}
