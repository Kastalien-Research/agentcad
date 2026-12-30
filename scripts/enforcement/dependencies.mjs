// Host-only cache. A directory under the worker's group-writable shared
// workspace could be renamed by the guest, even if its files were read-only.
// Use a host-owned directory under a root-owned sticky parent instead.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, chownSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { digest } from "../acceptance/files.mjs";
import { approvedInputs, installBase, requireInputs } from "./install.mjs";
import { exportTree } from "./snapshot.mjs";
import { observationError, observationReason } from "./observation-errors.mjs";

const refused = () => { throw observationError("DEPENDENCY_CACHE"); };
const parent = "/private/tmp";
const prefix = join(parent, "uc-packages-");
const prepared = new WeakMap();

// Walk links as links. Reject linked stores, device files, unsafe owners,
// writable entries, hardlinks and resolutions outside the package tree.
// The digest binds type, relative path, execution bits, bytes and link text.
export function packageDigest(root, initialize = false) {
  const hash = createHash("sha256");
  const inside = path => path.startsWith(root + sep);
  const uid = process.getuid();
  let size = 0, count = 0;
  function visit(name) {
    const file = join(root, name), stat = lstatSync(file);
    if (stat.uid !== uid || ++count > 200000) refused();
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(file);
      if (isAbsolute(link) || !inside(resolve(dirname(file), link)) || !inside(realpathSync(file))) refused();
      hash.update(JSON.stringify(["link", name, link]));
      return;
    }
    const directory = stat.isDirectory();
    if (!directory && (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 2 ** 20 ||
        (size += stat.size) > 2 ** 31)) refused();
    const mode = directory || stat.mode & 0o111 ? 0o755 : 0o644;
    if ((stat.mode & 0o7777) !== mode) {
      if (!initialize) refused();
      chmodSync(file, mode);
    }
    hash.update(JSON.stringify([directory ? "directory" : "file", name, mode, directory ? 0 : stat.size]));
    if (directory) for (const entry of readdirSync(file).sort()) visit(join(name, entry));
    else hash.update(readFileSync(file));
  }
  try {
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) refused();
    visit("");
    return hash.digest("hex");
  } catch { refused(); }
}

function workerGroup(policy) {
  const { username, uid } = userInfo();
  const shared = "/Users/Shared/sv-" + username;
  const group = lstatSync(shared);
  const tmp = lstatSync(parent);
  const state = lstatSync(policy.state);
  if (!uid || uid !== policy.clientUid || process.platform !== "darwin" ||
      !tmp.isDirectory() || tmp.uid || !(tmp.mode & 0o1000) || realpathSync(parent) !== parent ||
      !state.isDirectory() || state.uid !== uid || state.mode & 0o077 || realpathSync(policy.state) !== policy.state ||
      !group.isDirectory() || !group.gid || group.uid !== uid || realpathSync(shared) !== shared) refused();
  const id = option => Number(execFileSync("/usr/bin/id", [option, "sandvault-" + username],
    { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }));
  if (policy.guestUid === uid || id("-u") !== policy.guestUid || id("-g") !== group.gid) refused();
  return group.gid;
}

function verify({ root, gid, packages }) {
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.gid !== gid ||
        (stat.mode & 0o7777) !== 0o750 || realpathSync(root) !== root ||
        readdirSync(root).join() !== "node_modules" ||
        packageDigest(join(root, "node_modules")) !== packages) refused();
  } catch { refused(); }
}

function cache(policy, id, expected) {
  const gid = workerGroup(policy);
  const key = digest([process.platform, process.arch, gid, id]);
  const file = join(policy.state, "packages-" + key + ".json");
  const prior = lstatSync(file, { throwIfNoEntry: false });
  let saved;
  if (expected && !prior) refused();
  if (prior) {
    if (!prior.isFile() || prior.nlink !== 1 || prior.mode & 0o077 || prior.uid !== process.getuid()) refused();
    saved = JSON.parse(readFileSync(file, "utf8"));
    if (expected && saved.packages !== expected) refused();
    if (saved.id !== id || saved.gid !== gid || !/^\/private\/tmp\/uc-packages-[A-Za-z0-9]{6}$/.test(saved.root) ||
        !/^[a-f0-9]{64}$/.test(saved.packages)) refused();
    if (lstatSync(saved.root, { throwIfNoEntry: false })) {
      verify(saved);
      return saved;
    }
  }

  const root = mkdtempSync(prefix);
  const pending = file + "." + randomUUID();
  let published = false;
  try {
    const stage = mkdtempSync(join(root, "install-"));
    if (installBase(policy, stage) !== id) refused();
    const modules = join(root, "node_modules");
    renameSync(join(stage, "node_modules"), modules);
    rmSync(stage, { recursive: true, force: true });
    const packages = packageDigest(modules, true);
    // A system cleanup may remove a temporary tree. Recreate only the
    // exact approved bytes. Never bless drift by replacing the digest.
    if (saved && saved.packages !== packages) refused();
    chownSync(root, process.getuid(), gid);
    chmodSync(root, 0o750);
    const record = { id, root, gid, packages };
    verify(record);
    const raw = JSON.stringify(record);
    writeFileSync(pending, raw, { flag: "wx", mode: 0o600 });
    if (saved) renameSync(pending, file);
    else linkSync(pending, file);
    published = true;
    if (readFileSync(file, "utf8") !== raw) refused();
    return record;
  } finally {
    rmSync(pending, { force: true });
    if (!published) rmSync(root, { recursive: true, force: true });
  }
}

function setup(policy) {
  const known = prepared.get(policy);
  try {
    if (known) {
      // A running supervisor or verifier can outlive temporary files.
      // Only absence permits recovery. A changed tree must still fail,
      // including disappearance between the two checks of an invocation.
      if (known.tree && !lstatSync(known.tree.root, { throwIfNoEntry: false })) {
        known.tree = cache(policy, known.id, known.tree.packages);
      }
      return known;
    }
    const { id, install } = approvedInputs(policy);
    const tree = install ? cache(policy, id) : undefined;
    const environment = id || policy.build ? { inputs: id, packages: tree?.packages ?? null,
      build: policy.build ?? null } : undefined;
    const result = { id, tree, environment };
    prepared.set(policy, result);
    return result;
  } catch (error) {
    if (observationReason(error)) throw error;
    refused();
  }
}

export function applicationEnvironment(policy) {
  return setup(policy).environment;
}

export function checkDependencies(policy, files) {
  requireInputs(setup(policy).id, files);
}

// No host path goes into the plan. Recheck the real directory on both
// sides of every invocation, including a timeout, bad build or failed run.
export function withDependencies(policy, files, run) {
  const { tree, environment } = setup(policy);
  checkDependencies(policy, files);
  if (tree) verify(tree);
  try { return run(tree && join(tree.root, "node_modules"), environment); }
  finally { if (tree) verify(tree); }
}

// Keep a native worker able to run the actual project. The temporary
// checkout link has no role in verifier measurements. It is removed before
// the supervisor collects files, and every observation uses a fresh export.
export async function withWorkerPackages(policy, cwd, base, run) {
  const { tree } = setup(policy);
  checkDependencies(policy, exportTree(cwd, base));
  if (!tree) return run();
  verify(tree);
  try { return await run(join(tree.root, "node_modules")); }
  finally { verify(tree); }
}
