import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grant, initialize, loadProfile, uid, type Audience, type Data, type Permission } from "../core.js";
import { Broker, wire } from "../service.js";

export function fixture(options: Parameters<typeof initialize>[2] = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-test-")));
  const cwd = join(root, "tree");
  mkdirSync(cwd);
  const dir = initialize(join(root, "state"), cwd, options).dir;
  let now = Date.now();
  function bind(actor: string, permissions: Permission[], config: Data = {}) {
    const info = grant(dir, cwd, {
      actor, session: uid(), epoch: "first", host: "executor", destination: "service", expires: now + 3600000,
      permissions, ...config,
    });
    const profile = loadProfile(info.file);
    const broker = new Broker(profile, cwd, () => now);
    function call(op: string, params: Data = {}, audience: Audience = "private", requestId = uid()) {
      return broker.call({ op, params, audience, requestId, schema: wire }, true);
    }
    return { ...info, broker, profile, call,
      one: (op: string, params: Data = {}, audience: Audience = "private", requestId = uid()) =>
        call(op, params, audience, requestId).items[0] as Data,
      capture: (data: Data = {}, key = uid()) => call("capture", { native: key, ...data }, "private", key).items[0] as Data };
  }
  return { root, cwd, dir, bind, now: () => now, advance(ms: number) { now += ms; },
    clean() { rmSync(root, { recursive: true, force: true }); } };
}
export type Fixture = ReturnType<typeof fixture>;
export type Actor = ReturnType<Fixture["bind"]>;
