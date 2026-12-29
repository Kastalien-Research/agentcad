// Disposable fixture only. Enable the project's wiki separately. HOME must
// be a fresh, short path outside the disposable checkout.
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { enroll, issue } from "../memory/authority.mjs";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";

const [op, home, arg, host, session, module] = process.argv.slice(2);
const producer = join(home, "producer");
const consumer = join(home, "consumer");
const work = "invoice-review";
const family = "currency";
if (op === "init") {
  const worktree = realpathSync(arg);
  enroll(home, worktree, { features: ["coordination"], intervalMs: 30000, windowMs: 120000 });
  const shared = {
    producer: "launcher",
    epoch: "test",
    worktree,
    destination: "host",
    purpose: "wiki-demo",
    expires: Date.now() + 3600000,
    permissions: ["coordinate"],
  };
  issue(
    home,
    {
      ...shared,
      actor: "producer",
      host: "host",
      session: "demo",
      permissions: ["coordinate", "assign", "publish"],
      families: [family],
    },
    producer,
  );
} else if (op === "bind") {
  const shared = {
    actor: "consumer",
    host,
    session,
    producer: "launcher",
    epoch: "test",
    worktree: realpathSync(arg),
    destination: "host",
    purpose: "wiki-demo",
    expires: Date.now() + 3600000,
  };
  issue(home, { ...shared, permissions: ["gate"] }, join(home, "inbox"));
  issue(home, { ...shared, permissions: ["coordinate"] }, consumer);
  await call(producer, "assign", {
    work,
    problem: "invoice-channel",
    owner: "consumer",
    modules: [module],
    expected: 0,
  });
  await call(consumer, "depend", {
    work,
    family,
    property: "units",
    basis: "opened",
    reason: "Opened currency document.",
  });
} else if (op === "send") {
  const result = await call(producer, "reportChange", {
    family,
    expected: Number(arg),
    delta: "Currency units changed.",
    opening: "Review invoice units. Which conversion applies?",
  });
  console.log(JSON.stringify(result.targets[0]));
} else if (op === "ack") {
  console.log(JSON.stringify(await call(consumer, "acknowledge", { request: arg })));
} else if (op === "inspect") {
  console.log(JSON.stringify(await call(producer, "channel", { exchange: arg })));
} else throw new Error("Expected init, bind, send, ack or inspect.");
