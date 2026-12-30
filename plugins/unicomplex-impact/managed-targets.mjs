// An unenrolled working directory confers no authority over an enrolled
// target. Keep this check independent of the built wiki, the Hub and SQLite.
// Adapted from packages/decision-wiki/src/core/targets.ts. Never evaluate
// shell expressions or recursively enumerate a project in the hook.
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { managedEnrollment, projectLocation } from "./project.mjs";

function* words(text) {
  let word = "", quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") {
      const next = text[++i];
      if (next && next !== "\n") word += next;
    } else if (quote === ch) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (!quote && ch === "#" && !word) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (!quote && /[\s;|&<>()]/.test(ch)) {
      if (word) yield { word };
      word = "";
      if (ch === "\n" || !/\s/.test(ch)) yield { op: ch };
    } else word += ch;
  }
  if (word) yield { word };
  yield { op: ";" };
}

function* shellPaths(command, base, depth = 0) {
  if (depth > 5) throw new Error("Use a direct command for nested file operations.");
  let cwd = base, previous = base, args = [], redirect = false;
  for (const { word, op } of words(command)) {
    if (word) {
      if (redirect) { yield [cwd, word]; redirect = false; }
      else args.push(word);
      continue;
    }
    if (op === ">" || op === "<") { redirect = true; continue; }
    redirect = false;
    if (!args.length) continue;
    let i = 0;
    for (; i < args.length && (/^[A-Za-z_]\w*=/.test(args[i]) ||
        ["command", "env", "sudo", "if", "then", "else", "do", "!", "exec"].includes(args[i])); i++) {
      if (args[i].includes("=")) yield [cwd, args[i].slice(args[i].indexOf("=") + 1)];
    }
    const program = args[i++] ?? "";
    const tool = basename(program);
    if (program.includes("/")) yield [cwd, program];
    if (["cd", "pushd"].includes(tool)) {
      const dest = args.at(-1);
      const path = dest === "-" ? previous : dest === tool ? homedir() : dest;
      yield [cwd, path];
      [previous, cwd] = [cwd, expand(cwd, path)];
    } else if (tool === "popd") [cwd, previous] = [previous, cwd];
    else if (["sh", "bash", "zsh", "dash", "fish"].includes(tool) && /^-\w*c$/.test(args[i])) {
      if (args[i + 1]) yield* shellPaths(args[i + 1], cwd, depth + 1);
      for (const arg of args.slice(i + 2)) yield [cwd, arg];
    } else {
      let dir = cwd;
      for (; i < args.length; i++) {
        const arg = args[i];
        if (tool === "git" && arg.startsWith("-C")) {
          const target = arg.slice(2) || args[++i];
          if (target) { yield [dir, target]; dir = expand(dir, target); }
        } else if (/^[-\w.]+=/.test(arg)) yield [dir, arg.slice(arg.indexOf("=") + 1)];
        else if (/^-(?:o|f|t)\//.test(arg)) yield [dir, arg.slice(2)];
        else if (!arg.startsWith("-") && !["echo", "printf"].includes(tool)) yield [dir, arg];
      }
    }
    args = [];
  }
}

function expand(cwd, file) {
  const path = file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => homedir())
    .replace(/^\$(?:PWD|\{PWD\})(?=\/|$)/, () => cwd);
  return isAbsolute(path) ? path : cwd + sep + path;
}

function* targets(input, cwd) {
  const args = input.tool_input ?? {};
  const dir = typeof args.workdir === "string" ? expand(cwd, args.workdir) :
    typeof args.cwd === "string" ? expand(cwd, args.cwd) : cwd;
  if (dir !== cwd) yield [cwd, dir];
  for (const key of ["file_path", "filePath", "notebook_path", "path", "source", "destination", "old_path", "new_path",
    "source_path", "destination_path", "target_file", "target", "directory", "glob"]) {
    if (typeof args[key] === "string") yield [dir, args[key]];
  }
  for (const value of [args.paths, args.files]) if (Array.isArray(value)) {
    for (const file of value) yield [dir, typeof file === "string" ? file : file?.path];
  }
  const tool = input.tool_name ?? "";
  if (tool === "Glob") yield [dir, args.pattern];
  const command = typeof args === "string" ? args : args.command ?? args.cmd ?? args.input ?? args.patch;
  if (typeof command !== "string") return;
  if (/apply_patch$/.test(tool) || tool === "Bash") {
    for (const [, path] of command.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): ([^\r\n]+)\r?$/gm)) {
      yield [dir, path];
    }
  }
  if (/^(?:Bash|shell|exec_command|shell_command)$/.test(tool)) yield* shellPaths(command, dir);
}

function getStat(file) {
  try { return lstatSync(file, { throwIfNoEntry: false }); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) return;
    throw error;
  }
}

// Check the entered path as well as each physical path. A link can point at
// another link, a missing file or a directory followed by "..". Normalizing
// the full string before following links would miss the latter case.
function* locations(path, stat) {
  yield resolve(path);
  let links = 0, dir = sep;
  const segments = path.split(sep).reverse();
  while (segments.length) {
    const part = segments.pop();
    if (!part || part === ".") continue;
    if (part === "..") { dir = dirname(dir); continue; }
    const file = join(dir, part);
    if (!stat(file)?.isSymbolicLink()) { dir = file; continue; }
    if (++links > 40) throw new Error("Too many symbolic links in tool destination.");
    yield file;
    const link = readlinkSync(file);
    if (isAbsolute(link)) dir = sep;
    segments.push(...link.split(sep).reverse());
  }
  yield dir;
}

export function protectedTarget(project, input) {
  const info = new Map(), checked = new Map();
  function stat(file) {
    if (!info.has(file)) info.set(file, getStat(file));
    return info.get(file);
  }
  const state = resolve(project.state);
  const privateRoots = [state];
  const pin = join(state, "verification/verifier.json");
  const file = stat(pin);
  if (file?.isFile() && file.size <= 16384) {
    const { socket } = JSON.parse(readFileSync(pin, "utf8"));
    if (typeof socket === "string" && isAbsolute(socket) && basename(socket) === "review.sock") {
      privateRoots.push(dirname(socket));
    }
  }
  if (process.env.UNICOMPLEX_VERIFIER_STATE) privateRoots.push(resolve(process.env.UNICOMPLEX_VERIFIER_STATE));
  function ownership(dir) {
    if (checked.has(dir)) return checked.get(dir);
    let answer;
    if (privateRoots.includes(dir)) answer = "private";
    else if (dir !== dirname(dir)) {
      // Only invoke Git at an actual project boundary, never once per word.
      // projectLocation follows linked worktrees to the common enrollment.
      if (stat(dir)?.isDirectory() && (stat(join(dir, ".git"))?.isFile() ||
          stat(join(dir, ".git/unicomplex-id")) || stat(join(dir, ".claude/state/unicomplex-id")))) {
        if (managedEnrollment(projectLocation(dir))) answer = "managed";
      }
      answer ??= ownership(dirname(dir));
    }
    checked.set(dir, answer);
    return answer;
  }
  const cwd = input.cwd || project.worktree;
  for (const [base, literal] of targets(input, cwd)) {
    if (typeof literal !== "string" || !literal || literal.includes("\0") ||
        /^[a-z]+:\/\//i.test(literal) || literal.length > 4096) continue;
    for (const path of locations(expand(base, literal), stat)) {
      const result = ownership(path);
      if (result) return result;
    }
  }
}
