// The guest's bare repository is private to the supervisor's workers.
// These hooks prevent accidents, including nested Git commands in scripts.
// The host still treats every guest file, ref and bundle as untrusted.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { words } from "../../plugins/unicomplex-impact/shell-words.mjs";

export const historyReasons = {
  history: "The supervisor collects your changes. Leave the assigned branch in place and do not commit or publish.",
  restore: "Git would replace files outside the edit hooks. Undo your own changes with Edit or apply_patch so the supervisor can check each path.",
};
const reason = historyReasons.history;
const inspect = new Set(["status", "log", "show", "diff", "diff-files", "diff-index", "diff-tree", "rev-list",
  "rev-parse", "ls-files", "ls-tree", "ls-remote", "show-ref", "grep", "blame", "cat-file", "describe", "merge-base",
  "name-rev", "shortlog", "check-ignore", "check-attr", "check-ref-format", "count-objects", "range-diff",
  "help", "version", "whatchanged", "add", "rm", "mv"]);
function allowed(args) {
  let i = 0;
  while (args[i]?.startsWith("-")) {
    const arg = args[i++];
    if (arg.startsWith("-c")) {
      const setting = arg.slice(2) || args[i++];
      if (!/^(?:color\.|core\.(?:quotepath|pager)=|diff\.algorithm=)/i.test(setting)) return false;
    }
    if (arg.startsWith("--config-env")) return false;
    if (["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"].includes(arg)) i++;
  }
  const verb = args[i++], rest = args.slice(i);
  if (!verb || inspect.has(verb)) return true;
  if (verb === "restore" || (verb === "checkout" && rest.includes("--"))) {
    throw new Error(historyReasons.restore);
  }
  if (["branch", "tag"].includes(verb)) {
    return !rest.length || rest.every(v => /^(?:--(?:show-current|list|all|remotes|verbose|no-color|contains|merged)|-[alrv]+)$/.test(v));
  }
  if (verb === "worktree" || verb === "stash") return rest[0] === "list" || (verb === "stash" && rest[0] === "show");
  if (verb === "remote") return !rest.length || ["-v", "--verbose", "show", "get-url"].includes(rest[0]);
  if (verb === "symbolic-ref") return rest.filter(s => !s.startsWith("-")).length === 1 &&
    !rest.some(s => s === "--delete" || /^-[^-]*d/.test(s));
  if (verb === "config") return ["--list", "--get", "--get-all", "--get-regexp", "get", "list", "-l"].includes(rest[0]);
  return false;
}

export function protectWorkerHistory(input) {
  if (input.tool_name !== "Bash") return;
  function check(command, depth) {
    if (depth > 5 || typeof command !== "string") throw new Error(reason);
    let args = [];
    for (const { word, op } of words(command)) {
      if (word) { args.push(word); continue; }
      if (!op || !args.length) continue;
      while (args.length && (/^[A-Za-z_]\w*=/.test(args[0]) ||
          ["command", "env", "sudo", "exec", "if", "then", "else", "elif", "do", "while", "until", "!", "time",
            "builtin", "nohup"].includes(args[0]))) args.shift();
      const tool = basename(args.shift() ?? "");
      if ((tool === "git" && !allowed(args)) || (tool.startsWith("git-") && !allowed([tool.slice(4), ...args])) ||
          (tool === "gh" && args.some(v => ["create", "merge", "ready", "release"].includes(v)))) throw new Error(reason);
      if (["sh", "bash", "zsh", "dash", "fish"].includes(tool) && /^-\w*c$/.test(args[0])) check(args[1], depth + 1);
      args = [];
    }
  }
  check(input.tool_input?.command, 0);
}

// A supervisor transaction moves one private branch and names that same
// snapshot in the same transaction. Previous and index refs can only be
// pinned under their own object IDs. No environment variable grants access.
const transaction = '#!/bin/sh\n[ "$1" = prepared ] || exit 0\n' + `/usr/bin/awk '
  function owner(id) {
    if (length(id) != 36 || id !~ /^[a-f0-9-]+$/ || (worker && worker != id)) bad=1
    worker=id
  }
  NF != 3 { bad=1; next }
  $3 == "HEAD" { head=$2; next }
  {
    n=split($3, part, "/")
    if (n == 4 && $3 ~ /^refs\\/heads\\/unicomplex\\//) {
      owner(part[4]); branch=$2; count++; next
    }
    if (n == 5 && $3 ~ /^refs\\/unicomplex\\/(attempts|recovered|index)\\// &&
        part[5] == $2 && ($1 ~ /^0+$/ || $1 == $2)) {
      owner(part[4])
      if (part[3] == "attempts") pin=$2
      next
    }
    bad=1
  }
  END {
    if (bad || count != 1 || branch ~ /^0+$/ || pin != branch || (head && head != branch)) exit 1
  }
' && exit 0
echo "${reason}" >&2
exit 1
`;
const refuse = '#!/bin/sh\necho "' + reason + '" >&2\nexit 1\n';

// Install only in an established private worker object store, never the
// host project or a user's hooks directory. Preserve any unknown hook.
export function installWorkerHistory(cwd, bare) {
  const git = (...args) => execFileSync("/usr/bin/git", ["rev-parse", "--path-format=absolute", ...args],
    { cwd, encoding: "utf8" }).trim();
  const hooks = join(bare, "hooks");
  if (realpathSync(bare) !== bare || git("--git-common-dir") !== bare || git("--git-path", "hooks") !== hooks) {
    throw new Error("Unexpected private worker hooks directory.");
  }
  mkdirSync(hooks, { recursive: true, mode: 0o700 });
  if (realpathSync(hooks) !== hooks) throw new Error("Linked worker hooks directory.");
  for (const [name, body] of Object.entries({ "reference-transaction": transaction, "pre-commit": refuse,
    "pre-push": refuse, "pre-rebase": refuse, "pre-merge-commit": refuse })) {
    const file = join(hooks, name);
    try { writeFileSync(file, body, { flag: "wx", mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || !(stat.mode & 0o100) ||
        readFileSync(file, "utf8") !== body) throw new Error("Unrecognized private worker hook. Preserved " + name);
  }
}
