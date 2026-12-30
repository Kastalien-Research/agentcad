import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { authority } from "../enforcement/key.mjs";
import { bindManaged } from "../enforcement/authority.mjs";
import { installGitChecks } from "../enforcement/install-git.mjs";
import { enableProject, managedEnrollment, markManaged, projectEndpoint, projectLocation, supervisorSession } from "../../plugins/unicomplex-impact/project.mjs";

const repo = resolve(import.meta.dirname, "../..");

export function hostKey(cwd, create = false) {
  const { state, root, worktree } = projectLocation(cwd);
  const file = resolve(process.env.UNICOMPLEX_HUB_TOKEN_FILE || join(state, "hub-token"));
  if (create) mkdirSync(state, { recursive: true, mode: 0o700 });
  if (!existsSync(dirname(file))) throw new Error("Missing Hub credential directory. Run pnpm supervisor setup first.");
  const parent = realpathSync(dirname(file));
  if ([repo, root, worktree, "/Users/Shared"].some(dir => parent === dir || parent.startsWith(dir + sep))) {
    throw new Error("Store the Hub key outside shared directories, Git checkouts and the Docker build context.");
  }
  if (create && !existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
  }
  if (!existsSync(file)) throw new Error("Missing Hub credential. Run pnpm supervisor setup first.");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error("The Hub key must be a private, host-owned file (0600).");
  }
  const token = readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid Hub key.");
  return { file, token };
}

export async function protectedHub(url, token) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp\/modern$/.test(url)) {
    throw new Error("Managed workers require an enrolled, loopback Unicomplex Hub.");
  }
  const request = (path, method, headers) => fetch(new URL(path, url), { method, headers, redirect: "error", signal: AbortSignal.timeout(5000) });
  for (const [method, path] of [["GET", "/info"], ["POST", "/mcp"], ["POST", "/mcp/modern"],
    ["POST", "/hub/api"], ["GET", "/events"], ["GET", "/dashboard"]]) {
    const response = await request(path, method);
    await response.body?.cancel();
    if (response.status !== 401) throw new Error("Unprotected Hub. Refusing to start guest workers.");
  }
  const headers = { authorization: "Bearer " + token };
  const info = await request("/info", "GET", headers);
  if (!info.ok) throw new Error("Hub authentication failed.");
  const data = await info.json();
  if (data.server?.name !== "unicomplex") throw new Error("Unexpected Hub identity.");
  if (data.endpoints?.includes("/health/coordination")) {
    const ready = await request("/health/coordination", "GET", headers);
    await ready.body?.cancel();
    if (!ready.ok) throw new Error("The Hub coordination backend is unavailable.");
  }
}

export async function setup(cwd) {
  if (managedEnrollment(projectLocation(cwd))?.paused) throw new Error("Owner paused managed supervision.");
  execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd });
  if (realpathSync(cwd) !== projectLocation(cwd).worktree) throw new Error("Select a Git project root.");
  const { publicFile, managed } = authority(cwd, true);
  if (!managed && managedEnrollment(projectLocation(cwd))) throw new Error("A managed deployment cannot be downgraded.");
  const { file, token } = hostKey(cwd, true);
  const port = process.env.UNICOMPLEX_HUB_PORT || "1731";
  const url = "http://127.0.0.1:" + port + "/mcp/modern";
  const enrolled = projectEndpoint(cwd);
  if (enrolled && enrolled !== url) throw new Error("Refusing to replace the existing Hub enrollment.");
  const image = execFileSync(join(repo, "scripts/celld-image.sh"), { encoding: "utf8" }).trim();
  const env = { ...process.env, UNICOMPLEX_HUB_TOKEN_FILE: file, CELLD_IMAGE: image,
    UNICOMPLEX_REVIEW_KEY_FILE: publicFile };
  execFileSync("docker", ["compose", "-f", "docker-compose.yml", "-f", "docker-compose.sandvault.yml",
    "up", "-d", "--build"], { env, cwd: repo, stdio: "inherit" });
  for (let attempt = 0; ; attempt++) {
    try { await protectedHub(url, token); break; }
    catch (error) { if (attempt >= 30) throw error; await delay(1000); }
  }
  if (!enrolled || projectLocation(cwd).previous) enableProject(cwd, url);
  installGitChecks(cwd);
  const actor = await connectProject(cwd);
  if (managed) {
    bindManaged(authority(cwd), actor, file);
    markManaged(cwd, actor);
    actor.managed = true;
  }
  return actor;
}

export async function connectProject(cwd) {
  if (managedEnrollment(projectLocation(cwd))?.paused) throw new Error("Owner paused managed supervision.");
  const url = projectEndpoint(cwd);
  const { token } = hostKey(cwd);
  await protectedHub(url, token);
  process.env.UNICOMPLEX_HUB_TOKEN = token;
  const project = projectLocation(cwd);
  if (realpathSync(cwd) !== project.worktree || !project.id) throw new Error("Select an enrolled project root.");
  const actor = await supervisorSession(cwd);
  const enrollment = managedEnrollment(project);
  if (enrollment) {
    if (enrollment.supervisor !== actor.agentId || enrollment.workspaceId !== actor.workspaceId) {
      throw new Error("Managed supervisor binding changed.");
    }
    let deployment;
    try { deployment = authority(cwd); } catch { /* Report the missing or invalid pin below. */ }
    if (!deployment?.managed) throw new Error("No valid managed verifier for this project. Check managed setup and the verifier pin.");
  }
  if (actor.url !== url || actor.teamRunId !== project.id) throw new Error("Project binding changed.");
  // Use the same authenticated Hub handler via its data-only transport.
  // Code Mode clips large results, including otherwise valid event pages.
  const hub = async (method, args) => {
    const operation = method.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
    const response = await fetch(new URL("/hub/api", url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ ...args, operation }),
    });
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(method + " failed. " + (result.error ?? response.status));
    return result;
  };
  const status = await hub("workspaceStatus", { workspaceId: actor.workspaceId, agentId: actor.agentId });
  if (status.coordination?.backend !== "celld") throw new Error("An active celld workspace is required.");
  // Authority for a local supervisor observation only. The supervisor
  // credential and enrollment are both subject to revocation at use.
  function authorize() {
    const current = managedEnrollment(project);
    if (current?.paused || (enrollment && (current?.supervisor !== actor.agentId ||
        current?.workspaceId !== actor.workspaceId))) return false;
    if (process.env.UNICOMPLEX_REVIEW_CREDENTIAL || hostKey(cwd).token !== token ||
        projectLocation(cwd).file !== project.file || projectEndpoint(cwd) !== url) return false;
    const db = new DatabaseSync(project.file, { readOnly: true });
    try {
      return db.prepare(`SELECT agent_id FROM sessions JOIN project ON session_id=run_id
        WHERE host='supervisor' AND run_id=? AND workspace_id=? AND url=?`)
        .get(actor.teamRunId, actor.workspaceId, url)?.agent_id === actor.agentId;
    } finally { db.close(); }
  }
  return { ...actor, managed: !!enrollment, cwd: project.worktree, hub, authorize, state: join(project.state, project.id, "workers"),
    async verify() {
      if (!authorize()) throw new Error("The owner paused or changed the supervisor enrollment.");
      return protectedHub(url, token);
    } };
}
