import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// Command-position detection ported from core-harness 08d3216,
// tooling/verification/src/Gate.ts. Include push, PR publication, quoted
// option values and command separators. No override or retry exemption.
const gitWrite = /(?:^|[;&|(\n])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|command|env|sudo)\s+)*(?:\/\S*\/)?git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+(commit|push)(?=\s|[;&|)]|$)/;
const pullRequest = /(?:^|[;&|(\n])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|command|env|sudo)\s+)*(?:\/\S*\/)?gh(?:\s+(?:-R|--repo)(?:=|\s+)\S+)?\s+pr\s+(?:create|ready|merge)(?=\s|[;&|)]|$)/;

export function publication(command) {
  // An explicitly invoked shell's -c string starts a new command position.
  const source = command.replace(/(?:^|[;&|(\n])\s*(?:\/\S*\/)?(?:ba|z)?sh\s+-\w*c\s+(['"])(.*?)\1(?=\s|[;&|)]|$)/gs, "\n$2\n");
  const conditional = source.replace(/(?:^|[;\n])\s*(?:if|then|elif|else|do|while|until|!)\s+/g, "\n");
  if (/\bgh\s+api\b.*(?:\/pulls\b|graphql\b)|\b(?:curl|wget)\b.*(?:\/pulls\b|graphql\b)/s.test(source)) return "pr";
  return gitWrite.exec(conditional)?.[1] ?? (pullRequest.test(conditional) ? "pr" : undefined);
}

// Interpreters and compound shell commands can edit without a literal
// path. During an impact keep simple file inspection and the Hub available.
export function actionFor(event, input) {
  if (event === "stop") return "stop";
  if (readTool(input)) return;
  if (/__(?:(?:create|merge)_pull_request|push_files|create_or_update_file|delete_file|create_commit)$/.test(input.tool_name)) return "pr";
  if (input.tool_name !== "Bash") return "edit";
  const command = (input.tool_input?.command ?? "").trim();
  const publish = publication(command);
  if (publish) return publish;
  if (/[\n\r;&|<>$\x60()\\]/.test(command) || /--(?:output|pre|ext-diff|textconv)/.test(command)) return "edit";
  if (/^(?:pwd|ls|cat|head|tail|stat|wc|grep|rg|git\s+(?:status|diff|log|show|ls-files|rev-parse))(?=\s|$)/.test(command)) return;
  return "edit";
}

// Port of quality-diversity/.claude/hooks/pre_tool_use.sh,
// is_claude_dir_modification. Protect direct file tools, both sides of
// moves, patch headers and literal shell changes across both hosts.
const controls = /(?:^|\/)(?:\.(?:codex|claude)(?:$|\/(?:hooks(?:\.json)?|settings[^/]*|config\.toml|plugins)(?:\/|$))|\.git\/(?:hooks|config|unicomplex-id|unicomplex-used)(?:\/|$)|(?:\.agents\/plugins|\.claude-plugin)\/marketplace\.json$|plugins\/unicomplex-impact(?:\/|$)|scripts\/enforcement\/(?:authority|verifier|seals|service|review-session|review-guest|reviewer|review-proof|publication|decide|observer|snapshot|release|key|install-git|clear-abandoned|operator|owner-auth|direct-files)(?:\.mjs$|\/|$)|src\/celld\/worker\/(?:completion\.ts|review-key\.json)$)/i;

function guardedPath(cwd, file, privatePath) {
  if (!file) return false;
  const absolute = resolve(cwd, file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir()));
  const protectedPath = path => {
    if (privatePath) return privatePath(path);
    if (controls.test(path) || path === import.meta.dirname || path.startsWith(import.meta.dirname + "/")) return true;
    for (const root of [process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) {
      if (root && (path === root || path.startsWith(root + "/") && controls.test(".codex" + path.slice(root.length)))) return true;
    }
    return false;
  };
  if (protectedPath(absolute)) return true;
  // Follow existing ancestors even if the proposed file does not exist yet.
  let path = absolute;
  const parts = [];
  while (path !== dirname(path)) {
    try { return protectedPath(join(realpathSync(path), ...parts)); }
    catch { parts.unshift(basename(path)); path = dirname(path); }
  }
  return false;
}

export const readTool = input => ["Read", "Grep", "Glob"].includes(input.tool_name);

// Inspect an explicitly named script as well as its invocation. This
// catches a local wrapper containing a literal bypass. This is not an
// interpreter sandbox and cannot constrain arbitrary generated code.
function scriptControls(command, cwd) {
  const launch = /(?:^|[;&|\n(])\s*(?:[\w]+=[^\s]+\s+)*(?:(?:\S*\/)?(?:node|python3?|ruby|bash|sh|zsh)\s+)?["']?([^'"\s;|&()]+\.(?:[cm]?js|ts|sh|py|rb|command))(?=["'\s;|&)]|$)/g;
  for (const [, name] of command.matchAll(launch)) {
    let source;
    try {
      const file = realpathSync(resolve(cwd, name));
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return true;
      source = readFileSync(file, "utf8");
    } catch { continue; } // The invocation itself will fail for a missing file.
    if (/--no-verify\b|core\.hooksPath|\bosascript\b|\bopen\b[^\n]*(?:\.command\b|\b(?:Terminal|iTerm2?)\b)/i.test(source)) return true;
    // gh publishes without invoking the repository's Git hooks.
    if (/\bgh\b[^\n]{0,128}\b(?:api|create|ready|merge)\b/i.test(source)) return true;
  }
  return false;
}

// Raw host storage is never an agent-facing read interface. Check these
// before even read-only Bash and wiki callbacks, including resolved symlinks.
export function privateAccess(input, project) {
  const args = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  const roots = [project.state, project.file, process.env.UNICOMPLEX_HUB_TOKEN_FILE].filter(Boolean);
  for (const root of [...roots]) {
    try {
      const resolved = realpathSync(root);
      if (resolved !== root) roots.push(resolved);
    } catch { /* Retain lexical protection before enrollment is complete. */ }
  }
  const sensitive = path => roots.some(root => path === root || path.startsWith(root + "/") || path.startsWith(root + "-"));
  const restricted = path => guardedPath(cwd, path, sensitive);
  if (input.tool_name === "Bash") {
    const text = (args.command ?? "").replace(/["'\\]/g, "");
    if (roots.some(root => text.includes(root)) ||
        /\b(?:UNICOMPLEX_(?:HUB_TOKEN(?:_FILE)?|STATE_DIR)|AGENTCAD_STATE_DIR|direct_use|local_observations|host\.pem|project\.sqlite|direct-use\.sqlite|acceptance\.sqlite|reviews\.sqlite|review\.sock|managed-signing\.pk8)\b/i.test(text)) return true;
    return text.split(/[\s<>|;&=(),]+/).some(word => word.includes("/") && restricted(word));
  }
  if (input.tool_name === "apply_patch") {
    const changes = (args.command ?? args.input ?? "").matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm);
    return [...changes].some(([, path]) => restricted(path));
  }
  return [args.file_path, args.notebook_path, args.path, args.source, args.destination, args.glob, input.tool_name === "Glob" && args.pattern]
    .some(path => typeof path === "string" && restricted(path));
}

export function protectsHooks(input) {
  if (readTool(input)) return false;
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  const cwd = input.cwd || process.cwd();
  const guarded = file => guardedPath(cwd, file);
  if (/__apply_patch$/.test(tool)) return true; // Unstructured MCP patches have no native target list.
  if (tool !== "apply_patch" && tool !== "Bash") {
    const targets = [args.file_path, args.notebook_path, args.path, args.source, args.destination];
    const path = p => typeof p === "string" && p.trim();
    if (/__move_file$/.test(tool) && (!path(args.source) || !path(args.destination))) return true;
    if (/__(?:write_file|edit_file|move_file|replace_file_content|create_file)$/.test(tool) && !targets.some(path)) return true;
    return targets.some(p => path(p) && guarded(p));
  }
  const command = args.command ?? args.input ?? "";
  for (const [, path] of command.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)) {
    if (guarded(path)) return true;
  }
  if (tool === "apply_patch") return false;
  if (scriptControls(command, cwd)) return true;
  if (/\bsv\b[^\n]*(?:--profile[= ]+|-P\s*)["']?review\b|\bSV_PROFILE=["']?review\b|\bsandvault-[^\s/]+-review\b/i.test(command)) return true;
  // The operator's independent terminal must never be used as a client
  // tool. Reject Apple events and executable document launches here too.
  if (/\bosascript\b|\bopen\b[^\n]*(?:\.command\b|\b(?:Terminal|iTerm2?)\b)/i.test(command)) return true;
  if (/(?:clear-abandoned|operator|owner-auth|completion|install-git)\.mjs|\/scripts\/enforcement\/key\.mjs/.test(command)) return true;
  if (/--no-verify\b|\b(?:GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+)|GIT_DIR|GIT_INDEX_FILE)\s*=|core\.hooksPath\b/i.test(command)) return true;
  if (actionFor("pre-tool-use", input) === undefined) return false;
  const invocation = command.replace(/^UC_DIRECT_USE=(1|report) node /, "");
  const runner = join(import.meta.dirname, "exercise.mjs") + " ";
  const subject = invocation !== command && invocation.startsWith(runner) ? invocation.slice(runner.length) : command;
  const literal = subject.replace(/["'\\]/g, "").replace(/\$(?:\{(?:CODEX_HOME|CLAUDE_CONFIG_DIR)\}|CODEX_HOME|CLAUDE_CONFIG_DIR)/g, ".codex");
  if (/\b(?:claude|codex)\s+(?:plugins?\s+(?:marketplace\s+)?(?:disable|remove|uninstall|update|install|add|upgrade)\b|.*?--disable(?:=|\s+)(?:plugins|hooks)\b|.*?-c\s+hooks\.)/i.test(literal)
      || /\bgit\b.*?\bconfig\b.*?\bcore\.hooksPath\b/i.test(literal)) return true;
  return literal.split(/[\s<>|;&=(),]+/).some(word => controls.test(word) || word.includes("/") && guarded(word));
}

export function requiresCompletion(action, wiki) {
  return action !== "edit" && wiki?.decision !== "block" && wiki?.hookSpecificOutput?.permissionDecision !== "deny";
}

export function awaitingSender(rows) {
  const blocks = rows.filter(row => row.severity === "blocking");
  return blocks.length > 0 && blocks.every(row => typeof row.respondedAt === "string" && Number.isFinite(Date.parse(row.respondedAt)));
}

export function pendingHold(rows) {
  const ids = rows.filter(row => row.severity === "blocking")
    .map(row => JSON.stringify({ impactId: row.impactId, targetProblemId: row.targetProblemId, respondedAt: row.respondedAt }));
  if (ids.length) return "Unicomplex pending blocking impacts " + ids.join(" ") +
    ". Use listImpacts and readWorkspaceEvents. Discuss in the target problem channel. Respond once with acknowledgeImpact (accepted or not_applicable). A response with respondedAt stays pending until the sender calls acknowledgeImpact with disposition cleared.";
}

export function hold(event, reason) {
  if (event === "stop") return { decision: "block", reason };
  return { hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason,
  } };
}
