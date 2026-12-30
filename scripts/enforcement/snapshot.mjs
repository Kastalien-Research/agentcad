// The verifier never opens a caller's worktree, .git/config, hooks, object
// directory, executable or alternate. Start from a private, pinned mirror.
// Changes enter a disposable index as bytes, with no checkout or filters.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { inScope, path } from "../workers/protocol.mjs";

export const oid = z.string().regex(/^[0-9a-f]{40}$/);
export const delta = z.array(z.strictObject({
  path: z.string().refine(name => path.safeParse(name).success),
  mode: z.enum(["000000", "100644", "100755"]), data: z.string().max(10 * 1024 * 1024),
})).max(256);

const bytes = data => {
  const value = Buffer.from(data, "base64");
  if (value.toString("base64") !== data) throw new Error("Noncanonical snapshot bytes.");
  return value;
};

function git(dir, args, input) {
  return execFileSync("/usr/bin/git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
    cwd: dir, input, timeout: 10000, maxBuffer: 9 * 2 ** 20, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

export function commitId(dir, raw, tree, base) {
  const content = bytes(raw);
  const headers = content.toString("utf8").split("\n\n", 1)[0].split("\n");
  if (headers[0] !== "tree " + oid.parse(tree) || headers[1] !== "parent " + oid.parse(base) ||
      headers.slice(2).some(line => /^(?:parent|tree) /.test(line))) throw new Error("Commit differs from inspected tree or parent.");
  return git(dir, ["hash-object", "-t", "commit", "--stdin"], content).toString().trim();
}

export function snapshot(policy, input, scopes, visit) {
  const { base, tree, files } = input;
  if (base !== policy.base || !oid.safeParse(base).success || !oid.safeParse(tree).success) {
    throw new Error("Unrecognized revision.");
  }
  const dir = mkdtempSync(join(policy.state, "snapshot-"));
  try {
    const source = realpathSync(join(policy.repository, "objects"));
    if (source !== join(policy.repository, "objects") || /[\r\n]/.test(source)) throw new Error("Unsafe base mirror.");
    git(dir, ["init", "-q", "--bare", "--template="]);
    writeFileSync(join(dir, "objects/info/alternates"), source + "\n", { flag: "wx" });
    git(dir, ["update-ref", "HEAD", base]);
    git(dir, ["read-tree", base]);
    const paths = new Set();
    const changes = [];
    for (const file of delta.parse(files)) {
      if (paths.has(file.path) || !inScope(file.path, scopes) ||
          (file.mode === "000000" && file.data)) throw new Error("Unauthorized or repeated change.");
      paths.add(file.path);
      const id = file.mode === "000000" ? "0".repeat(40) :
        git(dir, ["hash-object", "-w", "--stdin"], bytes(file.data)).toString().trim();
      changes.push(file.mode + " " + id + "\t" + file.path + "\0");
    }
    git(dir, ["update-index", "-z", "--index-info"], changes.join(""));
    if (git(dir, ["write-tree"]).toString().trim() !== tree) throw new Error("Tree mismatch.");
    const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
    const changed = git(dir, [...diff, "--name-only", "-z", base, tree, "--"]).toString().split("\0").filter(Boolean);
    if (changed.length !== paths.size || changed.some(name => !paths.has(name))) throw new Error("Incomplete change set.");
    const artifact = git(dir, [...diff, "--binary", base, tree, "--"]).toString();
    return visit({ dir, tree, base, artifact, changed });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Keep only independently reconstructed objects. This ref prevents garbage
// collection. Its presence cannot establish that the Hub saved a resolution.
export function retainRevision(policy, receipt, files, commit, revision) {
  const { base, tree } = receipt;
  const name = oid.parse(revision);
  snapshot({ ...policy, base }, { base, tree, files }, files.map(f => f.path), ({ dir }) => {
    if (commitId(dir, commit, tree, base) !== name) throw new Error("Review commit changed.");
    const stored = git(dir, ["hash-object", "-w", "-t", "commit", "--stdin"], bytes(commit)).toString().trim();
    if (stored !== name) throw new Error("Incomplete review commit.");
    const pack = git(dir, ["pack-objects", "--threads=1", "--stdout", "--revs"], name + "\n^" + base + "\n");
    git(policy.repository, ["index-pack", "--strict", "--stdin"], pack);
    git(policy.repository, ["update-ref", "refs/unicomplex/reviews/" + name, name]);
  });
  return retainedRevision(policy, receipt, name);
}

export function retainedRevision(policy, receipt, revision) {
  const name = oid.parse(revision);
  const actual = git(policy.repository, ["rev-parse", "--verify", "refs/unicomplex/reviews/" + name]).toString().trim();
  const raw = git(policy.repository, ["cat-file", "commit", name]).toString("base64");
  return actual === name && commitId(policy.repository, raw, receipt.tree, receipt.base) === name;
}

// Operator-only import. The service never accepts a checkout path, a local
// ref or bytes claiming to be an owner's approval. Use the selected host
// checkout's object directory as data even for a manually merged base.
export async function localBase(policy, objects, revision, visit) {
  const name = oid.parse(revision);
  const mirror = realpathSync(join(policy.repository, "objects"));
  if (realpathSync(objects) !== objects || /[\r\n]/.test(objects + mirror) ||
      objects.startsWith("/Users/Shared/") || mirror !== join(policy.repository, "objects") ||
      [objects, mirror].some(dir => lstatSync(join(dir, "info/alternates"), { throwIfNoEntry: false }))) {
    throw new Error("Unexpected object store.");
  }
  const dir = mkdtempSync(join(policy.state, "local-"));
  try {
    git(dir, ["init", "-q", "--bare", "--template="]);
    writeFileSync(join(dir, "objects/info/alternates"), objects + "\n" + mirror + "\n", { flag: "wx" });
    if (!onMainHistory(dir, name, name)) throw new Error("Select a full commit ID.");
    const base = oid.parse(policy.base);
    git(dir, ["merge-base", base, name]);
    const read = args => git(dir, args).toString().trim();
    const tree = oid.parse(read(["rev-parse", name + "^{tree}"]));
    const info = { revision: name, tree, parents: read(["show", "-s", "--format=%P", name]),
      subject: read(["show", "-s", "--format=%s", name]), changes: read(["diff", "--no-ext-diff",
        "--no-textconv", "--stat", "--stat-count=40", base, name, "--"]) };
    const incoming = git(dir, ["pack-objects", "--threads=1", "--stdout", "--revs"], name + "\n^" + base + "\n");
    return await visit(info, () => {
      git(policy.repository, ["index-pack", "--strict", "--stdin"], incoming);
      git(policy.repository, ["update-ref", "refs/unicomplex/owner/" + name, name]);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function ownerBase(policy, revision) {
  const name = oid.parse(revision);
  const file = join(policy.state, "owner-base-" + name + ".json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077 ||
      realpathSync(file) !== file) throw new Error("Invalid owner base.");
  const row = JSON.parse(readFileSync(file, "utf8"));
  if (row.version !== "uc.owner-base/1" || !Number.isSafeInteger(row.at) || row.at <= 0 ||
      row.revision !== name || row.workspaceId !== policy.workspaceId || row.teamRunId !== policy.teamRunId ||
      row.repository !== policy.repository || row.initial !== policy.base || row.supervisor !== policy.supervisor) return false;
  const ref = "refs/unicomplex/owner/" + name;
  const read = spec => git(policy.repository, ["rev-parse", "--verify", spec]).toString().trim();
  return read(ref) === name && read(ref + "^{tree}") === row.tree && onMainHistory(policy.repository, name, name);
}

// Only actual commits in the fetched history qualify. An object already in
// the mirror, a tag peeling to a commit or a sibling branch is insufficient.
export function onMainHistory(repository, revision, tip) {
  const name = oid.parse(revision);
  try {
    if (git(repository, ["cat-file", "-t", name]).toString().trim() !== "commit") return false;
    git(repository, ["merge-base", "--is-ancestor", name, oid.parse(tip)]);
    return true;
  } catch { return false; }
}

// The operator selects the upstream in advance. A request can provide only
// an object ID. Do not use the submitting checkout's remotes or FETCH_HEAD.
function fetchMain(policy) {
  if (!policy.trustedMain) throw new Error("No trusted main configured.");
  const ref = "refs/unicomplex/upstream/main";
  const previous = git(policy.repository, ["for-each-ref", "--format=%(objectname)", ref]).toString().trim();
  git(policy.repository, ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "fetch", "--no-tags", "--no-auto-maintenance",
    "--no-recurse-submodules", "--no-write-fetch-head", policy.trustedMain,
    "refs/heads/main:refs/unicomplex/incoming/main"]);
  const tip = git(policy.repository, ["rev-parse", "--verify", "refs/unicomplex/incoming/main^{commit}"]).toString().trim();
  if (previous) git(policy.repository, ["merge-base", "--is-ancestor", oid.parse(previous), oid.parse(tip)]);
  git(policy.repository, ["update-ref", ref, oid.parse(tip), previous || "0".repeat(40)]);
  return tip;
}

export function currentMain(policy, revision) {
  if (!policy.trustedMain) return false;
  const name = oid.parse(revision);
  return onMainHistory(policy.repository, name, fetchMain(policy));
}

// One reachability walk across retained reviews. Require the exact commit
// under its immutable name. A local branch, tag, sibling, or missing ref
// cannot suppress a warning. Overflow remains visible to supervisors.
export function mergedReviews(repository, tip) {
  const lines = git(repository, ["for-each-ref", "--merged=" + oid.parse(tip), "--sort=-committerdate",
    "--count=2048", "--format=%(objecttype) %(objectname) %(refname)", "refs/unicomplex/reviews/"])
    .toString().trim().split("\n");
  return lines.flatMap(line => {
    const [kind, name, ref] = line.split(" ");
    return kind === "commit" && oid.safeParse(name).success && ref === "refs/unicomplex/reviews/" + name ? [name] : [];
  });
}

export function publishedReviews(policy) {
  const tip = fetchMain(policy);
  return { tip, revisions: mergedReviews(policy.repository, tip) };
}

// Build a data-only export for the verifier's isolated application account.
// Refuse links, gitlinks, collisions and partial exports. Never execute the
// candidate on the signing account.
export function exportTree(dir, tree) {
  const files = git(dir, ["ls-tree", "-rlz", oid.parse(tree)]).toString().split("\0").filter(Boolean);
  // A real initial commit may have no files. Let the controls add their
  // own examples. Missing Git objects still fail ls-tree and a missing
  // candidate program cannot supply any execution evidence.
  if (!files.length) return [];
  if (files.length > 1024) throw new Error("Application tree outside export limits.");
  let size = 0;
  const entries = files.map(line => {
    const match = /^(100644|100755) blob ([0-9a-f]{40}) +([0-9]+)\t(.+)$/.exec(line);
    if (!match || (size += Number(match[3])) > 8 * 1024 * 1024) throw new Error("Unsupported application tree.");
    return { name: path.parse(match[4]), mode: match[1] === "100755" ? 0o700 : 0o600, id: match[2], length: Number(match[3]) };
  });
  const objects = git(dir, ["cat-file", "--batch"], entries.map(e => e.id + "\n").join(""));
  let pos = 0;
  return entries.map(({ name, mode, id, length }) => {
    const header = id + " blob " + length + "\n";
    if (objects.toString("ascii", pos, pos + header.length) !== header) throw new Error("Incomplete tree export.");
    pos += header.length;
    const data = objects.toString("base64", pos, pos + length);
    pos += length;
    if (objects[pos++] !== 10) throw new Error("Incomplete tree export.");
    return { name, mode, data };
  });
}
