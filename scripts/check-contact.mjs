// Disposable, local fixture for the direct-use workflow. No network and
// no installed client changes. The caller supplies its isolated state root.
import { writeFileSync, readFileSync, realpathSync, existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Owner, fileName } from "../src/memory/authority.ts";
import { assign, contact, tick } from "../src/memory/contacts.ts";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const [op, dir, store, ...args] = process.argv.slice(2);
const cwd = realpathSync(dir);
const state = realpathSync(process.env.UNICOMPLEX_STATE_DIR);
const project = projectLocation(cwd);
const path = join(store, "fixture.json");
const eventual = Date.now() + 4 * 3600000;
function inside(prefix, path) {
  const rel = relative(prefix, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel);
}
const roots = [realpathSync(tmpdir()), "/private/tmp", "/tmp"];
if (!project.file || !inside(state, project.file) ||
    ![cwd, state, store].every(item => roots.some(root => inside(root, item)))) {
  throw Error("Use an enrolled disposable checkout, isolated temporary state root and distinct temporary store.");
}
const marker = project.file + ".contacts.json";
const save = value => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
if (op === "init") {
  if (existsSync(marker)) throw Error("Fixture already exists.");
  const [host, ...modules] = args;
  if (!["claude", "codex"].includes(host) || !modules.length) throw Error("Supply claude|codex and one or more module names.");
  const authority = Owner.initialize(store, project.id, ["contacts"]);
  const a = new Owner(store);
  try {
    const sender = a.issue({ role: "agent", rights: ["contacts"], actor: "A", tree: cwd,
      host: "fixture", native: randomUUID(), expires: eventual });
    assign(a, { problem: "invoice", owner: "B", modules, lease: eventual, prior: 0 });
    save({ host, sender, modules });
    writeFileSync(marker, JSON.stringify({ version: 1, authority, enrollment: project.id, root: project.root,
      file: join(realpathSync(store), fileName), trees: [project.worktree] }), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ ready: true, modules }));
  } finally { a.close(); }
} else {
  const a = new Owner(store);
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (op === "bind") {
      data.recipient = a.issue({ role: "agent", rights: ["contacts"], actor: "B", tree: cwd, host: data.host,
        native: args[0], child: args[1], expires: eventual });
      save(data);
      console.log(JSON.stringify({ bound: true }));
    } else {
      const sender = a.session(data.sender, cwd);
      const recipient = a.session(data.recipient, cwd);
      const call = (s, name, p) => contact(s, name, p, randomUUID());
      if (op === "ask") {
        const [module, body] = args;
        const { exchange, request } = call(sender, "ask", { problem: "invoice", generation: 1, modules: [module], body });
        data.last = { exchange, request };
        save(data);
        console.log(JSON.stringify(data.last));
      } else if (op === "inbox") console.log(JSON.stringify(call(recipient, "inbox", {})));
      else if (op === "channel") console.log(JSON.stringify(call(sender, "channel", { exchange: args[0] ?? data.last.exchange })));
      else if (op === "ack") {
        const [exchange, request] = args;
        console.log(JSON.stringify(call(recipient, "ack", exchange ? { exchange, request } : data.last)));
      } else if (op === "tick") tick(a, p => { console.log(JSON.stringify(p)); return "dispatched"; });
      else throw Error("Use init, bind, ask, inbox, channel, ack or tick.");
    }
  } finally { a.close(); }
}
