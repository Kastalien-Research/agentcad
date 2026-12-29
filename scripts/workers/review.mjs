// Incoming Git objects remain in a private, bare quarantine. No checkout,
// merge, ref update, or credentialed remote operation in the host project.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inScope, path } from "./protocol.mjs";

export function inspectBundle(w, dir, head) {
  const file = join(dir, "worker.bundle");
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: dir, encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const objects = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    { cwd: w.cwd, encoding: "utf8" }).trimEnd();
  if (/[\r\n]/.test(objects)) throw new Error("Unexpected object store path.");
  git("init", "--bare", "-q");
  writeFileSync(join(dir, "objects/info/alternates"), objects + "\n");
  if (!/^[0-9a-f]{40}$/.test(head) || git("bundle", "list-heads", file).trim() !== head + " HEAD") {
    throw new Error("Expected exactly the guest HEAD in the bundle.");
  }
  git("bundle", "verify", file);
  git("-c", "fetch.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", file, "HEAD:refs/heads/review");
  if (git("rev-parse", "review^{commit}").trim() !== head) throw new Error("Unexpected review commit.");
  git("merge-base", "--is-ancestor", w.base, head);
  const range = w.base + ".." + head;
  if (git("rev-list", "--merges", range)) throw new Error("Review requires a linear worker branch.");
  const files = git("diff", "--name-only", "--no-renames", "-z", range).split("\0").filter(Boolean);
  for (const name of files) {
    if (!inScope(path.parse(name), w.writeScopes) || !w.edits?.includes(name)) {
      throw new Error("Changed path without an authorized tool call. " + name);
    }
  }
  const diff = git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", range);
  const patch = join(dir, "worker.patch");
  writeFileSync(patch, diff, { mode: 0o600 });
  return { head, base: w.base, files, bundle: file, patch, diff: diff.slice(0, 20000), truncated: diff.length > 20000 };
}

export async function review(w, state, sv) {
  const { head, dirty } = sv.snapshot(w);
  if (dirty) throw new Error("Worker checkout changed during review.");
  if (head === w.base) return { head, base: w.base, files: [] };
  const dir = mkdtempSync(join(state, "review-"));
  try {
    await sv.exportBundle(w, head, join(dir, "worker.bundle"));
    return inspectBundle(w, dir, head);
  } catch (error) {
    rmSync(dir, { force: true, recursive: true });
    throw error;
  }
}
