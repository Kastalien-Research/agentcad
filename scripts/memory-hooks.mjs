// Emit a separate opt-in example. Does not install hooks or rewrite settings.
import { resolve } from "node:path";
const host = process.argv[2];
if (!["claude", "codex"].includes(host)) throw new Error("Expected claude or codex");
const script = resolve(import.meta.dirname, "../plugins/unicomplex-impact/memory-observer.mjs");
const callbacks = host === "claude"
  ? ["SessionStart", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Stop", "SessionEnd"]
  : ["SessionStart", "PreToolUse", "PostToolUse", "PreModelRequest", "PostCompact", "Stop"];
if (host === "codex" && /["$\\\x60\n]/.test(script)) throw new Error("Unsupported plugin path");
const hook = host === "claude"
  ? { type: "command", command: "node", args: [script, host], timeout: 4 }
  : { type: "command", command: 'node "' + script + '" codex', timeout: 4 };
console.log(JSON.stringify({ hooks: Object.fromEntries(callbacks.map(c => [c, [{ hooks: [hook] }]])) }, null, 2));
