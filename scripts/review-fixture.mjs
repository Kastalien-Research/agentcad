// Test-only launcher. Requires an existing disposable Unicomplex enrollment.
// node --import tsx scripts/review-fixture.mjs <project> <host> <session> <module> init|ask|seen|inbox [text]
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { initialize, atomic, grant } from "../src/memory/control.ts";
import { coordinate } from "../src/memory/coordination.ts";

const [cwd, host, native, module, action, body] = process.argv.slice(2);
const project = projectLocation(cwd);
if (!process.env.UNICOMPLEX_STATE_DIR || !project.file || !project.id || !statSync(project.file).isFile())
  throw Error("Use an isolated enrolled fixture");
const base = join(project.state, project.id);
const fixture = join(base, "review-fixture.json");
const act = (login, op, data = {}) => atomic(login, (c) => coordinate(c, op, data, randomUUID()));
let accounts;
if (action === "init") {
  const owner = initialize(join(base, "exchange"), project.root, { features: ["coordinate"] });
  const issued = { roles: ["coordinate"], tree: project.worktree, expires: Date.now() + 3600000 };
  const a = grant(owner, {
    ...issued,
    principal: "producer",
    host: host === "claude" ? "codex" : "claude",
    native: randomUUID(),
  });
  const b = grant(owner, { ...issued, principal: "consumer", host, native, wiki: true });
  const channel = "review-" + module;
  act(owner, "assign", { work: module, owner: "consumer", generation: 0, modules: [module], channel });
  const save = (p, data) => writeFileSync(p, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  save(fixture, { a, b, owner });
  const key = join(base, "review-owner.json");
  save(key, owner);
  execFileSync(process.execPath, ["--import", "tsx", "src/memory/cli.ts", "bind-review", key, cwd]);
  console.log(JSON.stringify({ channel, module, host }));
} else {
  accounts = JSON.parse(readFileSync(fixture, "utf8"));
  const { a, b } = accounts;
  if (action === "ask")
    console.log(
      JSON.stringify(
        act(a, "ask", {
          work: module,
          generation: 1,
          change: randomUUID(),
          body: body ?? "Confirm the revised units.",
        }),
      ),
    );
  else if (action === "seen") {
    const pending = act(b, "inbox").filter((m) => m.ask && !m.acked && m.work === module);
    for (const m of pending) {
      act(b, "respond", { request: m.id, kind: "seen", body: "Seen" });
      console.log(JSON.stringify(act(a, "thread", { exchange: m.exchange_id })));
    }
  } else if (action === "inbox") console.log(JSON.stringify(act(b, "inbox")));
  else throw Error("Expected init, ask, seen or inbox");
}
