import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Audience, initialize, issue, kinds, roles, uid } from "../trust.js";
import { call, version } from "../protocol.js";

export const policy = {
  features: [
    "capture",
    "bodies",
    "share",
    "team",
    "sql",
    "graph",
    "topics",
    "coordination",
    "packets",
    "ranking",
    "tools",
    "host",
  ],
  classes: ["text", "binary", "structured"],
  admit: kinds.options,
  standing: kinds.options.filter((k) => k !== "input"),
  catalog: [
    { name: "traceProxy", description: "proxy check", tags: ["proxy"], schema: "v1" },
    { name: "testAmount", description: "invoice test", tags: ["invoice"], schema: "v1" },
  ],
};
export function fixture(opts: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-project-test-")));
  const worktree = join(root, "project");
  mkdirSync(worktree);
  const home = join(root, "private");
  const now = { ms: Date.now() };
  initialize(home, worktree, { ...policy, ...opts });
  const bind = (actor: string, overrides: Record<string, unknown> = {}) =>
    issue(home, {
      worktree,
      actor,
      host: "codex",
      version: "1",
      tree: "t1",
      sourceEpoch: "source",
      session: actor + "-session",
      task: "invoice",
      roles: roles.options,
      environment: "test",
      tools: "v1",
      classes: policy.classes,
      expires: now.ms + 86400000,
      audiences: ["private", "project"],
      ...overrides,
    });
  const invoke = (
    profile: string,
    op: string,
    params: unknown = {},
    audience: Audience = "private",
    requestId: string = uid()
  ) => call(profile, { schema: version, op, params, audience, requestId }, false, () => now.ms);
  const handle =
    (profile: string) =>
    (op: string, params: unknown = {}, audience: Audience = "private", requestId: string = uid()) => {
      const data = invoke(profile, op, params, audience, requestId);
      return "receipt" in data ? data.receipt : data;
    };
  return {
    bind,
    invoke,
    handle,
    home,
    now,
    worktree,
    root,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
