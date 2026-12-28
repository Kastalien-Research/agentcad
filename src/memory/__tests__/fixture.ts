import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { Desk, type Right, rights as flags, type Role, type Session, uuid } from "../base.js";
import { Archive } from "../vault.js";
import { Reader, type Operation } from "../reader.js";
import { Registry } from "../registry.js";
import { Reviews } from "../review.js";
import type { View } from "../events.js";

export function fixture(features: Right[] = flags.options, retentionMs = 3600000, quota = 16 * 1024 * 1024) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-")));
  const worktree = join(temp, "project");
  mkdirSync(worktree);
  const p = { id: uuid(), root: worktree, worktree, state: join(temp, "state") };
  let now = Date.now();
  const clock = () => now;
  const d = new Desk(Desk.initialize(p, { features, retentionMs, quota }), clock);
  const a = new Archive(d, (_b, target) => ({
    mapping: "map1",
    names: target.startsWith("src/api/") ? ["core", "api"] : target.startsWith("src/") ? ["core"] : [],
  }));
  const api = new Reader(a);
  const bind = (actor: string, overrides: Partial<Session> = {}) =>
    d.bind({
      host: "cooperating",
      actor,
      tree: "source",
      environment: "local",
      worktree,
      toolVersion: "1",
      adapter: "test-1",
      task: "invoice",
      native: uuid(),
      expires: now + 100000000,
      ...overrides,
    });
  const issue = (sid: string, role: Role, rights: Right[] = features) => d.issue(sid, role, rights);
  const identities = new Map<string, string>();
  function token(actor: string, role: Role) {
    const sid = identities.get(actor) ?? bind(actor);
    identities.set(actor, sid);
    return issue(sid, role);
  }
  const read = (
    t: string,
    op: Operation,
    params: Record<string, unknown> = {},
    view: View = "project",
    requestId = uuid(),
  ) => api.call(t, { schema: "uc.memory/1", requestId, view, op, params });
  const r = new Reviews(d);
  const reg = new Registry(d);
  const tick = (ms: number) => {
    now += ms;
  };
  onTestFinished(() => {
    d.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return { temp, worktree, p, d, a, api, clock, tick, bind, issue, token, read, r, reg };
}
