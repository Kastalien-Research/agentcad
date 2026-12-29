// Disposable client harness. All setup is per project, outside Git, with no
// installation, shared enrollment, model access or history collection.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";

const [action, directory, ...args] = process.argv.slice(2);
const cwd = realpathSync(directory);
const {file} = projectLocation(cwd);
const isTemp = path => [realpathSync(tmpdir()), realpathSync("/tmp")].some(base => path.startsWith(base + sep));
if (!isTemp(cwd) || !file || !isTemp(realpathSync(file))) throw Error("Disposable enrollment required");
const state = join(dirname(file), "review-fixture.json");
const call = (token, op, params) => {
  const result = invoke(cwd, token, request(op, params));
  return result.receipt ?? result.items;
};
function run() {
  if (action === "setup") {
    const [host, session, module, child = ""] = args;
    const {admin} = invoke(cwd, undefined, { reminders: { intervalMs: 30000, windowMs: 120000 } }, true);
    const expires = Date.now() + 86400000;
    function bind(actor, host, session, child = "") {
      const {sid} = call(admin, "bind", {actor, host, session, expires, child});
      return call(admin, "grant", {sid, roles: ["operator", "review"], destination: "local", expires}).credentialFile;
    }
    const A = bind("producer", "service", "synthetic");
    const B = bind("consumer", host, session, child);
    const task = call(A, "assign", {task: "invoice", owner: "consumer", generation: 0, modules: [module]});
    writeFileSync(state, JSON.stringify({A, B, admin}), {mode: 0o600, flag: "wx"});
    return task;
  }
  const { A, B, admin } = JSON.parse(readFileSync(state));
  if (action === "post") return call(A, "change", {
    summary: "Units changed", opening: args[0] ?? "Review invoice units", extra: ["invoice"],
  }).contacts[0];
  if (action === "ack") return call(B, "reply", {request: args[0], body: "Seen"});
  if (action === "pending") return call(B, "outstanding", {});
  if (action === "channel") return call(A, "channel", {exchange: args[0]});
  if (action === "bind") return call(admin, "bind", { actor: args[3] ?? "consumer", host: args[0],
    session: args[1], child: args[2] ?? "", expires: Date.now() + 86400000 });
  throw Error("Expected setup, post, ack, pending, channel or bind");
}
console.log(JSON.stringify(run()));
