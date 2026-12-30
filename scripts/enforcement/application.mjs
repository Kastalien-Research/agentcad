// Re-exercise approved applications under the existing default SandVault guest.
// The host checks every argv. No shell, caller path, caller environment,
// caller transcript, reviewer token or private state enters the guest.
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import { linkPackages } from "../workers/package-link.mjs";
import { withDependencies } from "./dependencies.mjs";
import { compilerDiagnostic, observationError } from "./observation-errors.mjs";
import { exportTree } from "./snapshot.mjs";

// The real build and the disposable repository diagnostic share the
// complete process options. pnpm 10 rewrites a lowercase false npm_config
// value to the empty string in package scripts. The uppercase form reaches
// nested invocations. pnpm 11 reads its own pmOnFail and offline settings.
export function buildOptions(cwd, home) {
  return { cwd, killSignal: "SIGKILL", timeout: 90000, maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: "en_US.UTF-8",
      CI: "true", GOMAXPROCS: "1", PNPM_MAX_WORKERS: "1", NO_UPDATE_NOTIFIER: "1",
      NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
      PNPM_CONFIG_OFFLINE: "true", PNPM_CONFIG_PM_ON_FAIL: "ignore", COREPACK_ENABLE_NETWORK: "0" } };
}

function runGuest(link, options, diagnose) {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const [host, client, worker, signer] = process.argv.slice(1);
  const env = process.env;
  const root = "/Users/Shared/sv-" + host;
  if (env.SV_NO_SANDBOX || env.SV_HOST_USER !== host || env.SV_WORKSPACE !== root ||
      env.SV_PROFILE !== "default" || fs.realpathSync(process.cwd()) !== root ||
      os.userInfo().username !== "sandvault-" + host || !process.getuid() ||
      String(process.getuid()) !== worker || [client, signer].includes(String(process.getuid()))) throw new Error("Invalid application sandbox.");
  const { files, args, entry, modules, build } = JSON.parse(fs.readFileSync(0, "utf8"));
  const cwd = fs.mkdtempSync(path.join(root, "observe-"));
  const home = build && fs.mkdtempSync(path.join(root, "build-home-"));
  try {
    const fixtures = new Map();
    const identity = file => {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || fs.realpathSync(file) !== file || stat.nlink !== 1n ||
          (stat.mode & 0o777n) !== 0o400n) throw new Error("Unexpected application input.");
      return [stat.dev, stat.ino, stat.ctimeNs, fs.readFileSync(file).toString("base64")].join(":");
    };
    for (const { name, mode, data } of files) {
      const file = path.resolve(cwd, name);
      if (!file.startsWith(cwd + "/")) throw new Error("Unsafe application path.");
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (fs.realpathSync(parent) !== parent) throw new Error("Linked application directory.");
      fs.writeFileSync(file, Buffer.from(data, "base64"), { mode, flag: "wx" });
      if (mode === 0o400) fixtures.set(file, identity(file));
    }
    const reject = (error, compiler) => process.stdout.write(JSON.stringify({ error, compiler }));
    let packages;
    try { packages = link(fs, cwd, modules); }
    catch { return reject("DEPENDENCY_CACHE"); }
    const intact = () => {
      for (const [file, id] of fixtures) {
        if (identity(file) !== id) throw new Error("Application changed a controlled input.");
      }
      try { packages?.(); return true; }
      catch { return false; }
    };
    if (build) {
      const built = spawnSync(build[0], build.slice(1), options(cwd, home));
      if (!intact()) return reject("DEPENDENCY_CACHE");
      if (built.error?.code === "ETIMEDOUT") return reject("BUILD_TIMEOUT");
      if (built.error || built.signal || built.status !== 0) {
        return reject("BUILD_FAILED", diagnose(built.stdout + "\n" + built.stderr));
      }
    }
    const program = path.resolve(cwd, entry);
    let source;
    try {
      const stat = fs.lstatSync(program);
      if (!program.startsWith(cwd + "/") || fs.realpathSync(program) !== program ||
          !stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 262144) throw new Error();
      if (args[0].startsWith("./") && !(stat.mode & 0o100)) return reject("ENTRY_MODE");
      if (build) source = fs.readFileSync(program).toString("base64");
    } catch { return reject(build ? "BUILD_OUTPUT" : "BUILD_MISSING"); }
    const result = spawnSync(args[0], args.slice(1), { cwd, killSignal: "SIGKILL", timeout: 30000,
      maxBuffer: 64000, env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", LANG: "en_US.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"] });
    if (!intact()) return reject("DEPENDENCY_CACHE");
    if (result.error || result.signal || !Number.isInteger(result.status)) {
      return reject(result.error?.code === "ETIMEDOUT" ? "timeout" : "failed");
    }
    process.stdout.write(JSON.stringify({ uid: process.getuid(), status: result.status, source,
      stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64") }));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    if (home) fs.rmSync(home, { recursive: true, force: true });
  }
}

export function entryPoint(args) {
  return args[0].startsWith("./") ? args[0].slice(2) : args[1];
}

// A bare approved entry point may take bounded application arguments.
// An existing policy with arguments is an exact invocation, not a prefix.
export function approvedInvocation(approved, args) {
  const length = approved[0].startsWith("./") ? 1 : 2;
  if (approved.length !== length) return equal(args, approved);
  return args.length <= 12 && equal(args.slice(0, length), approved) && args.slice(length).every(arg =>
    typeof arg === "string" && /^[a-zA-Z0-9_./:=+-]{1,1024}$/.test(arg) &&
    !/(?:^|[=:])\//.test(arg) && !arg.split(/[=:/]/).includes(".."));
}

// A controlled observation already invokes the application on this exact
// tree. Do not add an argument-free invocation which may be meaningless.
export function additionalApplications(policy, plan) {
  return (policy.applications ?? []).filter(approved =>
    !plan?.checks?.some(c => c.method === "program" && approvedInvocation(approved, c.argv)));
}

// This function accepts only the public application input. Keep the
// comparison, expected outputs, example roles and review on the host.
export function runApplication(policy, files, args, phase = "candidate") {
  const { username, homedir, uid } = userInfo();
  if (process.platform !== "darwin" || !uid || uid !== policy.clientUid || username.startsWith("sandvault-") ||
      !/^[a-zA-Z0-9._-]+$/.test(username) || !policy.applications.some(approved => approvedInvocation(approved, args)) ||
      ![uid, policy.verifierUid, policy.guestUid].every(id => Number.isSafeInteger(id) && id > 0) ||
      new Set([uid, policy.verifierUid, policy.guestUid]).size !== 3) {
    throw new Error("Independent direct use is not configured for this application.");
  }
  const entry = entryPoint(args);
  return withDependencies(policy, files, (modules, environment) => {
    const data = files.find(file => file.name === entry)?.data;
    const build = policy.build;
    if (!build && !data) throw observationError("BUILD_MISSING");
    const root = "/Users/Shared/sv-" + username;
    const driver = "(" + String(runGuest) + ")(" + [linkPackages, buildOptions, compilerDiagnostic].map(String).join(",") + ")";
    const bytes = execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build",
      "shell", root, "--", "/opt/homebrew/bin/node", "-e", driver,
      username, String(policy.clientUid), String(policy.guestUid), String(policy.verifierUid)], {
      env: { HOME: homedir, USER: username, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
      input: JSON.stringify({ files, args, entry, build, modules }), timeout: build ? 130000 : 40000,
      killSignal: "SIGKILL", maxBuffer: 600000, stdio: ["pipe", "pipe", "pipe"],
    });
    const result = JSON.parse(bytes);
    if (result.error === "timeout") throw Object.assign(new Error("Application timed out."), { code: "ETIMEDOUT" });
    if (result.error === "BUILD_FAILED") {
      const code = phase === "base" ? "BUILD_BASE" : phase === "example" ? "BUILD_FAILED" : "BUILD_CANDIDATE";
      throw observationError(code, result.compiler);
    }
    if (result.error) throw observationError(result.error);
    if (!Number.isSafeInteger(result.uid) || result.uid <= 0 || result.uid !== policy.guestUid ||
        [uid, policy.verifierUid].includes(result.uid) || !Number.isInteger(result.status) ||
        result.status < 0 || result.status > 255) {
      throw new Error("Unverified application identity.");
    }
    const decode = (value, limit = 64000) => {
      const data = Buffer.from(value, "base64");
      if (data.length > limit || data.toString("base64") !== value) throw new Error("Invalid application result.");
      return data;
    };
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(decode(build ? result.source : data, 262144));
    if (!source || source.length > 65536) throw new Error("Missing or oversize application source.");
    return { entry, source, args, status: result.status, stdout: decode(result.stdout),
      stderr: decode(result.stderr), uid: result.uid, ...(environment && { environment }) };
  });
}

// This only explains a failed run. A matching error string can never turn
// a failure into a pass or replace the requested stdout/stderr comparison.
export function explainExit(stderr) {
  if (/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError|cannot load such file/i
    .test(stderr?.toString("utf8"))) throw observationError("DEPENDENCY_MISSING");
}

export function exercise(policy, snapshot, plan) {
  const applications = additionalApplications(policy, plan);
  if (!applications.length) {
    if (plan) return [];
    throw new Error("No approved application for this project.");
  }
  const files = exportTree(snapshot.dir, snapshot.tree);
  const phase = snapshot.tree === policy.base || snapshot.base === policy.base && !snapshot.changed?.length ?
    "base" : "candidate";
  return applications.map(args => {
    const { entry, source, stdout: data, stderr, uid, status, environment } = runApplication(policy, files, args, phase);
    if (status !== 0) explainExit(stderr);
    const stdout = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    if (status !== 0 || !stdout.trim()) throw new Error("Failed or empty application result.");
    return { entry, source, args, stdout, uid, tree: snapshot.tree, ...(environment && { environment }) };
  });
}
