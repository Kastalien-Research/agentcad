// Only for the disposable native host exercise. Requires a separate state root
// and existing synthetic project enrollment. No Hub calls or memory capture.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Desk, homeFor } from "../src/memory/base.ts";
import { Reviews } from "../src/memory/review.ts";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const [operation, cwd, ...args] = process.argv.slice(2);
if (!cwd || !process.env.UNICOMPLEX_STATE_DIR)
  throw Error("Set a disposable UNICOMPLEX_STATE_DIR and supply a checkout.");
const project = projectLocation(cwd);
if (
  !project.file ||
  !existsSync(project.file) ||
  !project.id ||
  !realpathSync(project.file).startsWith(realpathSync(process.env.UNICOMPLEX_STATE_DIR) + "/")
)
  throw Error("Expected fixture enrollment");
const home = homeFor(project);
if (operation === "init") Desk.initialize(project, { features: ["coordination"] });
const d = new Desk(home);
const api = new Reviews(d);
const file = join(home, "live-fixture.json");
const bind = (actor, host, native, child = "") =>
  d.bind({
    actor,
    host,
    native,
    child,
    worktree: project.worktree,
    tree: "test",
    environment: "fixture",
    toolVersion: "test",
    expires: Date.now() + 86_400_000,
    adapter: "fixture",
  });
try {
  let result;
  if (operation === "init") {
    const sid = bind("producer", "cooperating", randomUUID());
    const setup = d.issue(sid, "coordinator", ["coordination"]);
    const producer = d.issue(sid, "publisher", ["coordination"]);
    writeFileSync(file, JSON.stringify({ setup, producer }), { mode: 0o600, flag: "wx" });
    result = { project: project.id, ready: true };
  } else {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    switch (operation) {
      case "bind": {
        const [host, native, child] = args;
        const actor = child ? "child" : "consumer";
        const sid = bind(actor, host, native, child);
        cfg[actor] = d.issue(sid, "reporter", ["coordination"]);
        writeFileSync(file, JSON.stringify(cfg));
        result = { actor };
        break;
      }
      case "post": {
        const [module, text, actor = "consumer"] = args;
        const task = actor + "-" + module;
        api.assign(cfg.setup, randomUUID(), { task, owner: actor, channel: task, modules: [module] });
        result = api.report(cfg.producer, randomUUID(), { change: randomUUID(), summary: text, add: [task] }, text)
          .targets[0];
        break;
      }
      case "ack":
        result = api.reply(cfg[args[1] ?? "consumer"], randomUUID(), { request: args[0], body: "Seen." });
        break;
      case "read":
        result = api.channel(cfg.producer, args[0]);
        break;
      default:
        throw Error("Expected init, bind, post, ack or read.");
    }
  }
  console.log(JSON.stringify(result));
} finally {
  d.close();
}
