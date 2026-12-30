// Command-position detection ported from core-harness 08d3216,
// tooling/verification/src/Gate.ts. Include push, PR publication, quoted
// option values and command separators. No override or retry exemption.
const gitWrite = /(?:^|[;&|(\n])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|command|env|sudo)\s+)*(?:\/\S*\/)?git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+(commit|push)(?=\s|[;&|)]|$)/;
const pullRequest = /(?:^|[;&|(\n])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|command|env|sudo)\s+)*(?:\/\S*\/)?gh(?:\s+(?:-R|--repo)(?:=|\s+)\S+)?\s+pr\s+(?:create|ready|merge)(?=\s|[;&|)]|$)/;

export function publication(command) {
  // An explicitly invoked shell's -c string starts a new command position.
  const source = command.replace(/(?:^|[;&|(\n])\s*(?:\/\S*\/)?(?:ba|z)?sh\s+-\w*c\s+(['"])(.*?)\1(?=\s|[;&|)]|$)/gs, "\n$2\n");
  return gitWrite.exec(source)?.[1] ?? (pullRequest.test(source) ? "pr" : undefined);
}

// Interpreters and compound shell commands can edit without a literal
// path. During an impact keep simple file inspection and the Hub available.
export function actionFor(event, input) {
  if (event === "stop") return "stop";
  if (/__(?:create|merge)_pull_request$/.test(input.tool_name)) return "pr";
  if (input.tool_name !== "Bash") return "edit";
  const command = (input.tool_input?.command ?? "").trim();
  const publish = publication(command);
  if (publish) return publish;
  if (/[\n\r;&|<>$\x60()\\]/.test(command) || /--(?:output|pre|ext-diff|textconv)/.test(command)) return "edit";
  if (/^(?:pwd|ls|cat|head|tail|stat|wc|grep|rg|git\s+(?:status|diff|log|show|ls-files|rev-parse))(?=\s|$)/.test(command)) return;
  return "edit";
}

export function requiresCompletion(action, wiki) {
  return action !== "edit" && wiki?.decision !== "block" && wiki?.hookSpecificOutput?.permissionDecision !== "deny";
}

export function pendingHold(rows) {
  const ids = rows.filter(row => row.severity === "blocking")
    .map(row => JSON.stringify({ impactId: row.impactId, targetProblemId: row.targetProblemId }));
  if (ids.length) return "Unicomplex pending blocking impacts " + ids.join(" ") +
    ". Use listImpacts and readWorkspaceEvents. Discuss each change in its target problem channel and acknowledgeImpact before retrying.";
}

export function hold(event, reason) {
  if (event === "stop") return { decision: "block", reason };
  return { hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason,
  } };
}
