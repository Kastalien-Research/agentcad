// Built-in source language. The host captures the complete request before
// launching the orchestrator. No command, recipe or module comes from a job.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { path } from "../workers/protocol.mjs";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function fileRequest(source) {
  const checks = [], scope = [];
  let offset = 0;
  for (const line of source.split("\n")) {
    const span = [offset, offset + line.length];
    offset += line.length + 1;
    if (!line.trim()) continue;
    const id = "line-" + (checks.length + 1);
    const match = /^Write (.+?) exactly (".*")$/.exec(line);
    try {
      if (!match) throw new Error();
      const file = path.parse(match[1]);
      const literal = JSON.parse(match[2]);
      if (typeof literal !== "string" || !literal.length || Buffer.from(literal).toString() !== literal ||
          scope.includes(file) || file.includes("\n")) throw new Error();
      scope.push(file);
      // A plausible partial write: the destination exists, the last
      // character is missing. Compare raw bytes including final newlines.
      const chars = Array.from(literal);
      checks.push({ id, span, method: "git-utf8", path: file, destination: file, window: "reviewed Git tree",
        population: "complete UTF-8 literal", weak: "file present with matching prefix",
        expected: [file, ...chars], omit: chars.length, negativeCode: "missing" });
    } catch {
      checks.push({ id, span }); // unmeasurable, never discard the line
    }
  }
  return { source, scope, checks, environment: "git-utf8-v1" };
}

export function original(file, cwd) {
  const name = realpathSync(file);
  const stat = lstatSync(name);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) ||
      name.startsWith(cwd + sep) || name.startsWith("/Users/Shared/") || stat.size > 64000) {
    throw new Error("Supply a private host request file outside the checkout.");
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(name));
}

function git(cwd, ...args) {
  return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
    cwd, timeout: 10000, maxBuffer: 2 ** 20, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

export function readTree(cwd, revision, file) {
  const entry = git(cwd, "ls-tree", "-z", revision, "--", path.parse(file)).toString();
  if (!entry) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
  if (!match || entry.slice(match[0].length) !== file + "\0") throw new Error("Expected a regular file.");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(git(cwd, "cat-file", "blob", match[1]));
}

export const revision = cwd => git(cwd, "rev-parse", "--verify", "HEAD^{commit}").toString().trim();

export function collectFile(check, { stimulus, read }) {
  const rows = text => text === null ? [] : [check.path, ...text];
  if (!stimulus) return rows(read(check.path));
  const dir = mkdtempSync(join(tmpdir(), "uc-control-"));
  try {
    git(dir, "init", "-q");
    mkdirSync(dirname(join(dir, check.path)), { recursive: true });
    writeFileSync(join(dir, check.path), stimulus.slice(1).join(""), { flag: "wx" });
    git(dir, "add", "-f", "--", check.path);
    const tree = git(dir, "write-tree").toString().trim();
    return rows(readTree(dir, tree, check.path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
