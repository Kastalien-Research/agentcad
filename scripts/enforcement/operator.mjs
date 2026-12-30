// Explicitly invoked at the Mac owner's terminal. This module is never
// imported by the supervisor, a plugin, the signing service or a client.
// Recovery works without the Hub, reviewer profile or a running verifier.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { manualTerminal } from "../../plugins/unicomplex-impact/completion.mjs";
import { managedEnrollment, projectEndpoint, projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { revision } from "../acceptance/files.mjs";
import { managedPolicy } from "./authority.mjs";
import { authority } from "./key.mjs";
import { authenticateOwner } from "./owner-auth.mjs";
import { localBase, oid, ownerBase } from "./snapshot.mjs";

const [action, path, id, ...rest] = process.argv.slice(2);
if (!["base", "pause", "resume"].includes(action) || !path || rest.length ||
    (action === "base" ? !oid.safeParse(id).success : id !== undefined)) {
  throw new Error("Usage: node --disable-sigusr1 scripts/enforcement/operator.mjs base PROJECT FULL_COMMIT_ID | pause PROJECT | resume PROJECT");
}
function terminal() {
  if (process.execArgv.length !== 1 || process.execArgv[0] !== "--disable-sigusr1" ||
      process.env.NODE_OPTIONS || process.env.SV_PROFILE || Object.keys(process.env).some(k => k.startsWith("GIT_")) ||
      !process.stdin.isTTY || !process.stdout.isTTY || !manualTerminal(true)) {
    throw new Error("Run directly at the owner's login shell with no agent, scripting wrapper or Git overrides.");
  }
}
terminal();
process.umask(0o077);
const cwd = realpathSync(path), project = projectLocation(cwd);
const actor = managedEnrollment(project);
if (!actor || project.worktree !== cwd) throw new Error("Choose a managed project root.");
const dir = join(project.state, project.id);
const saved = join(dir, "managed-paused.json");
const expected = JSON.stringify(actor);
function check() {
  terminal();
  const now = projectLocation(cwd);
  const info = lstatSync(dir);
  if (project.id !== now.id || project.file !== now.file || now.marker !== project.marker ||
      !info.isDirectory() || realpathSync(dir) !== dir || info.uid !== process.getuid() || info.mode & 0o077 ||
      JSON.stringify(managedEnrollment(now)) !== expected) throw new Error("Project changed or unsafe owner state.");
}
async function confirm(label, token) {
  check();
  console.log(JSON.stringify({ project: cwd, workspace: actor.workspaceId, action: label }, null, 2));
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (await input.question("Type " + token + " to authenticate this action. ") !== token) throw new Error("Cancelled.");
  } finally { input.close(); }
  authenticateOwner("Unicomplex " + label + " for " + actor.teamRunId);
  check();
}
check();
if (action === "base") {
  if (actor.paused || revision(cwd) !== id) throw new Error("Select the current committed HEAD of an active project.");
  const pin = authority(cwd);
  if (!pin.managed) throw new Error("Managed verifier required.");
  const readPolicy = () => managedPolicy(dirname(pin.socket), { ...actor, agentId: actor.supervisor,
    url: projectEndpoint(cwd) });
  const policy = readPolicy();
  if (ownerBase(policy, id)) {
    console.log("Previously admitted owner base", id);
  } else {
    await localBase(policy, join(dirname(project.marker), "objects"), id, async (info, store) => {
      console.log(JSON.stringify(info, null, 2));
      await confirm("trust this commit only as a starting point " + id, id);
      if (revision(cwd) !== id || JSON.stringify(readPolicy()) !== JSON.stringify(policy)) {
        throw new Error("Checkout or operator policy changed. No admission.");
      }
      store();
      const row = { version: "uc.owner-base/1", at: Date.now(), revision: id, tree: info.tree,
        initial: policy.base, repository: policy.repository, teamRunId: actor.teamRunId,
        workspaceId: actor.workspaceId, supervisor: actor.supervisor };
      writeFileSync(join(policy.state, "owner-base-" + id + ".json"), JSON.stringify(row),
        { flag: "wx", mode: 0o600 });
      if (!ownerBase(readPolicy(), id)) throw new Error("Could not confirm owner base.");
      console.log("Admitted one base. No review, task completion or publication authorization issued.", id);
    });
  }
} else {
  const pause = action === "pause";
  if (!!actor.paused === pause) throw new Error("The project already has that setting.");
  const previous = pause ? null : readFileSync(saved, "utf8");
  await confirm(action + " managed supervision in every worktree", action.toUpperCase());
  const event = join(dir, "operator-" + randomUUID() + ".json");
  const record = JSON.stringify({ action, at: Date.now(), teamRunId: actor.teamRunId,
    workspaceId: actor.workspaceId, supervisor: actor.supervisor });
  writeFileSync(event, record, { flag: "wx", mode: 0o600 });
  if (readFileSync(event, "utf8") !== record) throw new Error("Missing operator record.");
  if (pause) writeFileSync(saved, record, { flag: "wx", mode: 0o600 });
  else {
    const file = lstatSync(saved);
    if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 ||
        file.mode & 0o077 || readFileSync(saved, "utf8") !== previous) throw new Error("Pause record changed.");
    renameSync(saved, event + ".previous");
  }
  const current = managedEnrollment(projectLocation(cwd));
  if (current?.teamRunId !== actor.teamRunId || !!current.paused !== pause) throw new Error("Recovery state unconfirmed.");
  console.log(pause ? "Managed supervision paused. Host work remains restricted." : "Managed supervision available.");
}
