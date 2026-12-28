import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { enroll, issue } from "../memory/authority.mjs";
import { handle } from "../memory/broker.mjs";
import { memory } from "../memory/service.mjs";

export const classes = [
  "proposal",
  "result",
  "test_result",
  "denied",
  "approved_message",
  "measurement",
  "context_reset",
  "session_open",
  "session_close",
  "gap",
  "returned",
  "tool_error",
  "timeout",
  "dispatch",
  "verified",
  "hub_event",
  "opened",
];
const tools = [
  { name: "invoice", description: "compute invoice", tags: ["invoice"], version: "v1" },
  { name: "trace", description: "check currency units", tags: ["units"], version: "v1" },
];
export function fixture(t, { policy = {}, wiki = true, host = "host" } = {}) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-")));
  const home = join(path, "svc");
  const tree = join(path, "tree");
  t.after(() => rmSync(path, { force: true, recursive: true }));
  mkdirSync(join(tree, ".claude"), { recursive: true });
  if (wiki)
    writeFileSync(
      join(tree, ".claude/decision-wiki.json"),
      JSON.stringify({
        version: 1,
        modules: {
          api: { globs: ["src/**"], gate: false },
          billing: { globs: ["src/billing/**"], gate: true },
          ui: { globs: ["ui/**"] },
        },
      }),
    );
  let time = 10_000;
  let service = memory();
  enroll(home, tree, {
    features: [
      "capture",
      "history",
      "bodies",
      "sharing",
      "graph",
      "sql",
      "rankEvidence",
      "rankTools",
      "packets",
      "binary",
    ],
    bodyKinds: [...classes, "report", "challenge"],
    sharedKinds: classes,
    allowedMedia: ["text/plain", "application/octet-stream"],
    quota: 32 * 1024 * 1024,
    retentionMs: 900000,
    intervalMs: 30000,
    windowMs: 120000,
    catalog: tools,
    ...policy,
  });
  function client(options = {}) {
    const grant = {
      actor: "worker",
      host,
      session: "s1",
      producer: "host",
      epoch: "test",
      worktree: tree,
      destination: "test",
      purpose: "tests",
      expires: 1e9,
      permissions: ["capture", "read", "agent", "measure", "withdraw", "curate"],
      classes,
      tree: "snapshot",
      noPins: true,
      environment: "development",
      toolVersion: "v1",
      originFamily: "meter",
      tools: ["invoice", "trace"],
      ...options,
    };
    const { token, lease } = issue(home, grant);
    function invoke(op, params = {}, requestId = randomUUID()) {
      return handle(home, { schema: "uc.memory/1", token, op, params, requestId }, () => time, service);
    }
    invoke.capture = (native, params = {}, key = native) =>
      invoke(
        "capture",
        {
          kind: "approved_message",
          native,
          session: grant.session,
          host: grant.host,
          child: grant.child,
          ...params,
        },
        key,
      );
    return Object.assign(invoke, { token, lease, grant });
  }
  return {
    client,
    home,
    tree,
    path,
    advance: (ms) => (time += ms),
    clock: () => time,
    restart: () => {
      service = memory();
    },
  };
}
