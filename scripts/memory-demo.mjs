// Calibration only. No enrollment changes, no live account configuration.
import { randomUUID } from "node:crypto";
import { copyFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { initialize, issue, transact } from "../src/memory/authority.ts";
import { attach, events, exact } from "../src/memory/vault.ts";

const [command, directory, ...args] = process.argv.slice(2);
if (!directory) throw Error("prepare NEW_DIR PROJECT codex|claude [SUCCESSOR_WORKTREE] or recover DIR");
const dir = resolve(directory);
const target = join(dir, "successor.json");
function prepare() {
  const [cwd, host, tree] = args;
  const { root, worktree, id } = projectLocation(cwd);
  if (!id || ![realpathSync(tmpdir()), "/private/tmp", "/tmp"].some((p) => worktree.startsWith(p + "/")))
    throw Error("Use a disposable enrolled project in a temporary directory.");
  const admin = initialize(
    dir,
    { root, worktree, id },
    {
      capture: true,
      bodies: true,
      release: true,
      projectReads: true,
      sql: true,
      standing: ["start", "resume", "reset", "stop", "close", "proposal", "returned", "error"],
    },
  );
  const expires = Date.now() + 3600000;
  const observer = issue(admin.file, {
    actor: "unassigned",
    host,
    session: "reserve-" + randomUUID(),
    tree: worktree,
    destination: "local-host",
    roles: ["capture", "share"],
    expires,
  });
  const second = projectLocation(tree || cwd);
  if (second.id !== id || second.root !== root) throw Error("Wrong project.");
  const successor = issue(admin.file, {
    actor: "successor",
    host: host === "codex" ? "claude" : "codex",
    session: randomUUID(),
    tree: second.worktree,
    destination: "operator",
    roles: ["read", "project"],
    expires,
  });
  copyFileSync(observer.file, join(dir, "observer.json"));
  copyFileSync(successor.file, target);
  return { command: "node plugins/unicomplex-impact/dist/memory-observer.cjs", reserved: true };
}
function recover() {
  return transact(target, "project", (ctx) => {
    const v = attach(ctx, "project");
    return events(ctx, v).map((e) => ({
      session: e.session,
      actor: e.actor,
      host: e.host,
      turn: e.turn,
      kind: e.kind,
      tool: e.data.tool,
      call: e.data.call,
      ref: e.ref,
      fidelity: e.fidelity,
      text: e.size === null ? undefined : exact(ctx, v, e).toString(),
    }));
  });
}
if (!["prepare", "recover"].includes(command)) throw Error("Unknown command");
console.log(JSON.stringify(command === "prepare" ? prepare() : recover(), null, 2));
