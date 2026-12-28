import { mkdtempSync, realpathSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { type Grant, type Policy, type Role, initialize, issue, uid } from "../authority.js";
import { type Observation } from "../events.js";
import { capture } from "../intake.js";
import { protocol, request } from "../service.js";
import { registry } from "../registry.js";
import { channel } from "../channel.js";

export function world(options: Partial<Policy> = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-")));
  onTestFinished(() => rmSync(temp, { force: true, recursive: true }));
  const root = join(temp, "root");
  mkdirSync(root);
  const dir = join(temp, "state");
  const admin = initialize(dir, { root, id: uid(), worktree: root }, options).file;
  let time = Date.now();
  const clock = () => time;
  const grant = (actor: string, roles: Role[], extra: Partial<Grant> = {}) =>
    issue(admin, {
      host: "cooperator",
      session: uid(),
      actor,
      roles,
      tree: root,
      expires: time + 10000000,
      destination: "local-host",
      ...extra,
    });
  const call = (file: string, op: string, params = {}, requestId = uid(), view?: string) =>
    request(file, { schema: protocol, requestId, op, params, view }, clock);
  const items = (file: string, op: string, params = {}) => call(file, op, params).items as any[];
  const reg = (file: string, op: string, params = {}, key = uid()) =>
    registry(file, op, params, key, clock) as any;
  const assign = (task: string, owner: string, expected = 0, modules = ["billing"]) =>
    channel(admin, "assign", { task, owner, expected, modules, expires: time + 1000000 }, uid(), clock);
  const post = (file: string, params: unknown, key = uid()) =>
    channel(file, "post", params, key, clock) as { message: string };
  const thread = (file: string) => channel(file, "thread", {}, undefined, clock) as any[];
  const put = (file: string, e: Partial<Observation>, key = uid()) =>
    capture(file, { native: key, kind: "observation", ...e }, key, undefined, clock);
  return {
    admin,
    temp,
    root,
    dir,
    grant,
    clock,
    advance: (ms: number) => {
      time += ms;
    },
    call,
    items,
    reg,
    assign,
    post,
    thread,
    put,
  };
}
