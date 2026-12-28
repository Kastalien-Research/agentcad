// Disposable callback fixture. Supply approved complete lines as a JSON array
// on stdin. No project or client configuration is modified by this helper.
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { enroll, issue } from "../memory/authority.mjs";
const [home, worktree, readerTree, host] = process.argv.slice(2);
const classes = [
  "session_open",
  "session_close",
  "proposal",
  "returned",
  "tool_error",
  "turn_end",
  "context_reset",
];
const approvedLines = JSON.parse(readFileSync(0, "utf8"));
enroll(home, worktree, {
  features: ["capture", "history", "bodies", "sharing", "sql"],
  quota: 2 * 1024 * 1024,
  retentionMs: 3600000,
  bodyKinds: ["returned"],
  sharedKinds: classes,
  allowedMedia: ["text/plain"],
});
const common = { expires: Date.now() + 3600000, epoch: "test", purpose: "observer-demo", destination: "local" };
issue(
  home,
  {
    ...common,
    actor: "worker",
    host,
    worktree,
    session: "bootstrap",
    producer: "native-hook",
    bootstrap: true,
    permissions: ["capture"],
    classes,
    approvedLines,
  },
  join(home, "observer"),
);
issue(
  home,
  {
    ...common,
    actor: "successor",
    host: host === "claude" ? "codex" : "claude",
    worktree: readerTree,
    session: "successor",
    producer: "reader",
    permissions: ["read"],
    audience: "project",
  },
  join(home, "reader"),
);
