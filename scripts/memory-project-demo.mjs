// Owner-side setup for a synthetic project. Accept two worktrees from the same
// existing repository. No client installation, project writes or network use.
import { join } from "node:path";
import { enroll, issue } from "../memory/authority.mjs";
const [home, writer, reader] = process.argv.slice(2);
const kinds = [
  "proposal",
  "test_result",
  "returned",
  "denied",
  "dispatch",
  "measurement",
  "verified",
  "context_reset",
  "gap",
  "timeout",
  "session_open",
  "session_close",
  "approved_message",
  "tool_error",
  "result",
];
const tools = [
  { name: "lookup", description: "inspect invoice", tags: ["invoice"], version: "v1" },
  { name: "trace", description: "check units and rounding", tags: ["units"], version: "v1" },
];
enroll(home, writer, {
  features: [
    "capture",
    "history",
    "bodies",
    "sharing",
    "sql",
    "graph",
    "rankEvidence",
    "rankTools",
    "packets",
    "binary",
  ],
  quota: 32 * 1024 * 1024,
  retentionMs: 3600000,
  bodyKinds: [...kinds, "report", "challenge"],
  sharedKinds: kinds,
  allowedMedia: ["text/plain", "application/octet-stream"],
  catalog: tools,
});
const common = {
  epoch: "test",
  purpose: "synthetic",
  destination: "local",
  expires: Date.now() + 3600000,
  environment: "fixture",
  tree: "synthetic-revision",
  toolVersion: "v1",
  noPins: true,
};
const observer = {
  ...common,
  actor: "producer",
  host: "codex",
  session: "worker",
  worktree: writer,
  producer: "fixture",
  permissions: ["capture", "measure", "read", "withdraw"],
  originFamily: "witness",
  classes: kinds,
};
issue(home, observer, join(home, "producer"));
const agent = {
  ...common,
  actor: "successor",
  host: "claude",
  session: "reader",
  producer: "assistant",
  audience: "project",
  permissions: ["read", "agent"],
  task: "investigation",
  tools: tools.map((item) => item.name),
  worktree: reader,
};
issue(home, agent, join(home, "reader"));
issue(
  home,
  {
    ...agent,
    producer: "fixture",
    permissions: ["capture", "measure", "withdraw"],
    audience: "private",
    originFamily: "tests",
    classes: kinds,
  },
  join(home, "executor"),
);
