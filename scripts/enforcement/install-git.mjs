// Project setup installs the checks. Only an operator's explicit --refresh
// may move hooks between trusted installations. Never change Git config.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const heading = "#!/bin/sh\n# Unicomplex reviewed publication\n";
const repair = "From a trusted Unicomplex checkout, run node scripts/enforcement/install-git.mjs --refresh /absolute/path/to/project";

// Do not look up a replacement through the invoking project's PATH. In
// particular, a link at the old location could cause Node's entry-point
// check in completion.mjs to compare two different module URLs.
function generated(event, node, entry) {
  const brew = node === "/opt/homebrew/bin/node" || node === "/usr/local/bin/node";
  return heading + [
    "runtime=" + quote(node),
    "checker=" + quote(entry),
    "installed() {",
    '  [ -f "$1" ] && [ ! -L "$1" ] &&',
    '    [ "$(cd -P "${1%/*}" 2>/dev/null && pwd -P)" = "${1%/*}" ]',
    "}",
    ...(brew ? [
      'target=$(/usr/bin/readlink "$runtime") || target=',
      'if printf "%s\\n" "$target" | /usr/bin/grep -Eq "^\\.\\./Cellar/node/[0-9][0-9._-]*/bin/node$"; then',
      '  runtime="${runtime%/bin/node}/${target#../}"',
      'fi',
    ] : []),
    'if ! installed "$runtime" || [ ! -x "$runtime" ] || ! installed "$checker" || [ ! -r "$checker" ]; then',
    "  echo 'Unicomplex held publication. The installed runtime or checker moved or is unavailable.' >&2",
    "  echo " + quote(repair) + " >&2",
    "  exit 1",
    "fi",
    'exec "$runtime" "$checker" ' + event + ' "$@"',
    "",
  ].join("\n");
}

// Match both this exact template and the one shipped at 83b73dd. Decode
// only our own quoted literals, then compare every byte, never eval a hook.
const literal = "'((?:[^'\\r\\n\\0]|'\\\\'')*)'";
const paths = new RegExp("^(?:exec |runtime=)" + literal + "(?: |\\nchecker=)" + literal);
function recognized(event, bytes) {
  const previous = paths.exec(bytes.toString("utf8").slice(heading.length));
  if (!previous) return false;
  const [node, entry] = previous.slice(1).map(s => s.replaceAll("'\\''", "'"));
  if (!isAbsolute(node) || !["node", "nodejs"].includes(basename(node)) ||
      !isAbsolute(entry) || !entry.endsWith("/plugins/unicomplex-impact/completion.mjs")) return false;
  const original = heading + "exec " + quote(node) + " " + quote(entry) + " " + event + ' "$@"\n';
  return bytes.equals(Buffer.from(original)) || bytes.equals(Buffer.from(generated(event, node, entry)));
}

function inspect(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o100)) {
    throw new Error("Existing Git hook preserved. Inspect " + file);
  }
  return readFileSync(file);
}

export function installGitChecks(cwd, { refresh = false, verifyOnly = false } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let common;
  try { common = git("rev-parse", "--path-format=absolute", "--git-common-dir"); }
  catch (error) {
    if (!verifyOnly && !refresh && error.status === 128 && error.stderr?.includes("not a git repository")) return;
    throw error;
  }
  const dir = join(realpathSync(common), "hooks");
  if (git("rev-parse", "--path-format=absolute", "--git-path", "hooks") !== dir) {
    throw new Error("This project uses a shared Git hooks path. Keep that path and chain the Unicomplex Git checks explicitly.");
  }
  const entry = realpathSync(join(import.meta.dirname, "../../plugins/unicomplex-impact/completion.mjs"));
  let node = realpathSync(process.execPath);
  for (const path of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    if (!node.startsWith(path.slice(0, -8) + "Cellar/node/")) continue;
    try { if (realpathSync(path) === node) node = path; }
    catch { /* Pin other installations to their canonical location. */ }
  }
  if (/[\r\n]/.test(entry + node)) throw new Error("Use installation paths without line breaks.");
  if (!verifyOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error("Unexpected linked hooks directory.");

  // Check every event before making any changes. Recheck old content just
  // before the atomic rename so a refresh never leaves an absent hook.
  const writes = [];
  for (const event of ["pre-commit", "prepare-commit-msg", "pre-push"]) {
    const file = join(dir, event);
    const body = generated(event, node, entry);
    const old = inspect(file);
    if (old) {
      if (old.equals(Buffer.from(body))) continue;
      if (!recognized(event, old)) throw new Error("Existing Git hook preserved. Chain the reviewed publication check in " + file);
      if (!refresh) throw new Error("Unicomplex Git hook needs an explicit refresh. " + repair);
    }
    if (verifyOnly) throw new Error("Missing Unicomplex Git hook. " + event);
    writes.push({ file, old, body });
  }
  for (const { file, old, body } of writes) {
    if (!old) {
      writeFileSync(file, body, { flag: "wx", mode: 0o700 });
      continue;
    }
    const tmp = file + "." + randomUUID();
    writeFileSync(tmp, body, { flag: "wx", mode: 0o700 });
    try {
      if (!inspect(file)?.equals(old)) throw new Error("Git hook changed during refresh. Inspect " + file);
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const refresh = args[0] === "--refresh";
  if (refresh) args.shift();
  if (args.length !== 1 || !args[0] || args[0].startsWith("-")) {
    throw new Error("Usage: node scripts/enforcement/install-git.mjs [--refresh] /path/to/project");
  }
  installGitChecks(args[0], { refresh });
}
