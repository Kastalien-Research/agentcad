// Disposable enrolled wiki fixture ONLY. The launcher sets
// UNICOMPLEX_COORDINATION=<new absolute dir>/reader.json before session start.
// Supply the actual session ID to bind after startup, before any edits.
import { copyFileSync, realpathSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { initialize, issue } from "../src/memory/authority.ts";
import { channel } from "../src/memory/channel.ts";

const [op, directory, ...args] = process.argv.slice(2);
if (!directory)
  throw Error("bind DIR PROJECT HOST SESSION MODULE [CHILD] | post DIR [BODY] | ack DIR MESSAGE | read DIR");
const dir = resolve(directory),
  a = join(dir, "sender.json"),
  b = join(dir, "reader.json");
const task = "invoice-review",
  generation = 1;
function run() {
  if (op === "bind") {
    const [cwd, host, session, module, child] = args;
    const { id, root, worktree, file } = projectLocation(cwd);
    if (
      !id ||
      !file ||
      (!worktree.startsWith(realpathSync(tmpdir()) + "/") &&
        !worktree.startsWith("/private/tmp/") &&
        !worktree.startsWith("/tmp/"))
    )
      throw Error("Use an enrolled disposable project under the system temporary directory.");
    const owner = initialize(dir, { id, root, worktree }).file,
      expires = Date.now() + 3600000;
    const shared = { roles: ["coordinate"], tree: worktree, expires, destination: "local-host", task };
    for (const [file, grant] of [
      [a, { actor: "producer", host: "cooperator", session: randomUUID() }],
      [b, { actor: "consumer", host, session, child }],
    ]) {
      const binding = issue(owner, { ...shared, ...grant });
      copyFileSync(binding.file, file);
    }
    const data = channel(
      owner,
      "assign",
      { task, owner: "consumer", modules: [module], expected: 0, expires },
      randomUUID(),
    );
    if (!readFileSync(b, "utf8")) throw Error("missing binding");
    return { task, generation: data.generation, module };
  }
  if (op === "post")
    return channel(
      a,
      "post",
      { task, generation, request: true, body: args[0] || "Please verify the revised invoice units." },
      randomUUID(),
    );
  if (op === "ack")
    return channel(
      b,
      "post",
      { task, generation, parent: args[0], request: false, disposition: "seen", body: "Seen." },
      randomUUID(),
    );
  if (op === "read") return channel(a, "thread", { task });
  throw Error("Unknown operation");
}
console.log(JSON.stringify(run()));
