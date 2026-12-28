// Disposable active host probe. Set the returned UC_OBSERVER_KEY only for the
// observer, never on the MCP reader. Run after learning a native session ID.
import { realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";

const [directory, host, session, child = ""] = process.argv.slice(2);
const cwd = realpathSync(directory);
const { file } = projectLocation(cwd);
const temp = path => [realpathSync(tmpdir()), realpathSync("/tmp")].some(base => path.startsWith(base + sep));
if (!temp(cwd) || !file || !temp(realpathSync(file))) throw Error("Disposable enrollment required");
const { admin } = invoke(cwd, undefined, { features: ["capture", "read", "team", "sql"] }, true);
const apply = (op, params) => invoke(cwd, admin, request(op, params)).receipt;
const kinds = ["start", "resume", "proposal", "result", "tool_error", "request", "reset", "end", "gap", "stop"];
apply("createVault", { name: "project", retentionMs: 86400000, quota: 1048576, classes: { kinds } });
function token(actor, host, session, child, roles) {
  const expires = Date.now() + 86400000;
  const { sid } = apply("bind", { actor, host, session, child, expires });
  return apply("grant", { sid, roles, expires, destination: "local", audience: "project" }).credentialFile;
}
const UC_OBSERVER_KEY = token("worker", host, session, child, ["capture"]);
const UC_MEMORY_KEY = token("successor", "service", "other", "", ["read"]);
console.log(JSON.stringify({UC_OBSERVER_KEY, UC_MEMORY_KEY}));
