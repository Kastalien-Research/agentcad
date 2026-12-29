import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grant, initialize } from "../control.js";
import type { Login, Policy, Role } from "../control.js";
import { uid } from "../common.js";
import { call } from "../service.js";

export function scenario(settings: Partial<Policy> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-")));
  const tree = join(base, "source");
  mkdirSync(tree);
  const owner = initialize(join(base, "state"), tree, settings);
  const start = Date.now();
  let time = start;
  const clock = () => time;
  const issue = (principal: string, roles: Role[], extra: Partial<Parameters<typeof grant>[1]> = {}) =>
    grant(owner, {
      principal,
      roles,
      tree,
      native: uid(),
      host: "host",
      expires: start + 86400000,
      ...extra,
    });
  const act = (user: Login, op: string, p: Record<string, unknown> = {}, key = uid()): any =>
    call(user, op, p, key, clock);
  return {
    owner,
    tree,
    base,
    act,
    issue,
    clock,
    start,
    tick: (ms: number) => {
      time += ms;
    },
    dispose: () => rmSync(base, { recursive: true, force: true }),
  };
}
