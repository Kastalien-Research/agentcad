// Trusted host only. No caller-selected executable, branch, remote, revision,
// checkout, Git argument, deployment action or merge permission.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acceptanceFor, availableDestination, boundApproval, destination, destinationId } from "../../plugins/unicomplex-impact/accepted.mjs";
import { permit } from "../../plugins/unicomplex-impact/completion.mjs";
import { checkOutgoing } from "../../plugins/unicomplex-impact/outgoing.mjs";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { livePolicy, reviewedResult } from "./review-proof.mjs";
import { installGitChecks } from "./install-git.mjs";

class PublicationHold extends Error {}
const hold = message => { throw new PublicationHold("Publication held. " + message); };
function git(cwd, ...args) {
  try {
    return execFileSync("/usr/bin/git", ["--no-replace-objects", ...args], {
      cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 45000, encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
        UNICOMPLEX_SUPERVISOR: process.env.UNICOMPLEX_SUPERVISOR || "managed-publication" },
    }).trimEnd();
  } catch (error) {
    if (args[0] === "merge") {
      // Only the local path list. Never pass through Git's network errors.
      const paths = String(error.stderr ?? "").split("\n").filter(line => line.startsWith("\t"))
        .map(line => JSON.stringify(line.trim().slice(0, 512))).slice(0, 12);
      if (paths.length) hold("Local paths would be overwritten. Preserved " + paths.join(", "));
    }
    hold("Git refused " + args[0] + ". Check the project, installed hooks and remote.");
  }
}
export function cleanBranch(cwd) {
  if (Object.keys(process.env).some(k => /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|CONFIG_|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|REPLACE_REF_BASE)/.test(k))) {
    hold("Use the enrolled checkout without Git path or configuration overrides.");
  }
  let target;
  try { target = destination(cwd); }
  catch { hold("Select a named feature branch with one matching fetch and push URL for origin."); }
  if (git(cwd, "status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=untracked")) {
    hold("The checkout has pending changes.");
  }
  const head = git(cwd, "rev-parse", "--verify", "HEAD^{commit}");
  const tree = git(cwd, "rev-parse", "--verify", "HEAD^{tree}");
  if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(tree)) hold("Unknown Git objects.");
  return { ...target, head, tree };
}

export function githubRepository(url) {
  const pair = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (!pair || /\/(?:\.|\.\.)$/.test(pair[1])) hold("A single github.com origin is required for a pull request.");
  return pair[1];
}
export function readRemote(cwd, target) {
  const lines = git(cwd, "ls-remote", "--symref", "origin", "HEAD", target.ref).split("\n");
  const name = lines.find(line => line.startsWith("ref: refs/heads/") && line.endsWith("\tHEAD"));
  if (!name) hold("Cannot identify the default branch.");
  const base = name.slice("ref: refs/heads/".length, -5);
  if (!base || base === target.branch || /^(?:main|master)$/i.test(target.branch)) hold("Select a feature branch.");
  const matches = lines.filter(line => line.endsWith("\t" + target.ref));
  if (matches.length > 1) hold("Ambiguous remote branch.");
  const revision = matches[0]?.split("\t")[0];
  if (revision && !/^[a-f0-9]{40}$/.test(revision)) hold("Invalid remote revision.");
  return { base, revision };
}

function checkUnchanged(cwd, target) {
  const now = cleanBranch(cwd);
  if (now.head !== target.head || now.targetId !== target.targetId || now.tree !== target.tree) {
    hold("Checkout, revision or destination changed.");
  }
  installGitChecks(cwd, { verifyOnly: true });
}
export function deliveryTarget(cwd, delivery) {
  if (delivery === "local" && !git(cwd, "remote").split("\n").includes("origin")) return;
  const target = cleanBranch(cwd);
  if (delivery === "local") {
    if (!isAbsolute(target.url)) hold("Local delivery requires a local origin or none.");
  } else githubRepository(target.url);
  const remote = readRemote(cwd, target);
  checkUnchanged(cwd, target);
  return { ...target, remote };
}

function chosen(project, target, applying, repair) {
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT receipt FROM acceptances").all()
      .map(row => boundApproval(db, JSON.parse(row.receipt).approval)).filter(a => a &&
        (repair ? a.sourceId === project.sourceArgs[2] &&
          (!a.targetId || repair.has(a.targetId)) : a.targetId === target.targetId));
    const children = applying ? rows.filter(a => a.base === target.head) : [];
    const matches = children.length ? children : rows.filter(a => a.revision === target.head);
    if (matches.length !== 1) hold("Expected one accepted revision for this checkout, branch and origin.");
    return matches[0];
  } finally { db.close(); }
}

async function confirmed(project, target, applying = false, repair) {
  await project.verify();
  const approval = chosen(project, target, applying, repair);
  const scope = { workspaceId: project.workspaceId, agentId: project.agentId };
  const { problems } = await project.hub("listProblems", scope);
  const problem = problems.find(p => p.output?.reviewId === approval.reviewId);
  if (!problem) hold("Missing signed Hub result.");
  for (const agentId of [scope.agentId, problem.assignedTo]) {
    const status = await project.hub("listImpacts", { ...scope, agentId, targetAgentId: agentId,
      status: "pending", blockingReports: true });
    if (!Array.isArray(status.blockingReports) || status.blockingReports.length ||
        status.impacts.some(row => row.severity === "blocking")) hold("Reconcile pending objections.");
  }
  const { claim, inspection, policy } = reviewedResult(project, problem);
  const receipt = acceptanceFor(project.state, claim, problem.completion.signature, inspection);
  if (receipt.approval.targetId !== (repair ? approval.targetId : target.targetId) ||
      !(applying && target.head === inspection.base) &&
      (target.head !== inspection.report.revision || target.tree !== inspection.tree)) hold("Wrong revision.");
  checkUnchanged(project.cwd, target);
  return { inspection, policy, approval: receipt.approval };
}

// Explicit recovery of an old unbound/default-branch acceptance. Both the
// original task and the destination come from host state. A valid previous
// feature binding can never be redirected, even to another branch of origin.
export async function bindAccepted(project) {
  const { cwd } = project;
  const target = deliveryTarget(cwd, livePolicy(project).policy.delivery);
  if (!target) hold("A publication destination is required.");
  const defaults = new Set([target.remote.base, "main", "master"]
    .map(branch => destinationId(cwd, "refs/heads/" + branch, target.url)));
  const { approval: a } = await confirmed(project, target, true, defaults);
  await checkOutgoing(project, target, livePolicy(project).pub, { tip: a.revision });
  const db = new DatabaseSync(join(project.state, "acceptance.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT receipt FROM acceptances WHERE attempt=?").get(a.attempt);
    const original = JSON.parse(row.receipt).approval;
    if (original.signature !== a.signature || original.targetId !== a.targetId ||
        original.reviewId !== a.reviewId || original.revision !== a.revision) hold("Confirmation changed.");
    checkUnchanged(cwd, target);
    availableDestination(db, { ...original, targetId: target.targetId });
    db.prepare("INSERT INTO publication_bindings VALUES(?,?,?,?,?)").run(a.attempt, a.reviewId, a.signature,
      a.targetId ?? null, target.targetId);
    if (boundApproval(db, original).targetId !== target.targetId) hold("Could not save this destination.");
    db.exec("COMMIT");
  } finally { db.close(); }
  const saved = await confirmed(project, target, true);
  if (saved.approval.reviewId !== a.reviewId) hold("Destination readback differs.");
  return { branch: target.branch, revision: a.revision };
}

// Let Git check path collisions at the write, including ignored files and
// directories. An unrelated notebook, local secret or build can stay put.
export function fastForward(cwd, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision)) hold("Expected a full commit ID.");
  git(cwd, "merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", "--quiet", revision);
}

// No merge commit. Apply only the accepted child of the current clean HEAD.
export async function applyAccepted(project) {
  const { cwd } = project;
  const target = cleanBranch(cwd);
  const { policy, approval: a } = await confirmed(project, target, true);
  if (!isAbsolute(target.url)) githubRepository(target.url);
  readRemote(cwd, target);
  await checkOutgoing(project, target, livePolicy(project).pub, { tip: a.revision });
  if (target.head !== a.revision) {
    git(cwd, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", policy.repository,
      "refs/unicomplex/reviews/" + a.revision);
    if (git(cwd, "show", "-s", "--format=%P", a.revision) !== target.head ||
        git(cwd, "rev-parse", a.revision + "^{tree}") !== a.tree) hold("Expected the directly reviewed child.");
    await confirmed(project, target, true);
    fastForward(cwd, a.revision);
  }
  const saved = cleanBranch(cwd);
  if (saved.targetId !== target.targetId || saved.head !== a.revision || saved.tree !== a.tree) {
    hold("The applied branch could not be confirmed.");
  }
  return { branch: target.branch, revision: a.revision };
}

// Also exercised against a real local bare repository by the continuity
// trial. No MCP tool offers a Git-only publication or selects a destination.
export async function pushAccepted(project, service, expected) {
  const { cwd } = project;
  const target = cleanBranch(cwd);
  if (expected && expected !== target.targetId) hold("Destination changed.");
  if (!isAbsolute(target.url)) githubRepository(target.url);
  const { approval: a } = await confirmed(project, target);
  const before = readRemote(cwd, target);
  if (before.revision !== target.head) {
    await checkOutgoing(project, target, livePolicy(project).pub, { tip: target.head });
    const authority = await service.ready();
    await confirmed(project, target);
    const actor = { ...project, pending: async () => (await project.hub("listImpacts", {
      agentId: project.agentId, targetAgentId: project.agentId, workspaceId: project.workspaceId, status: "pending",
    })).impacts };
    await permit(projectLocation(cwd), { session_id: project.teamRunId }, actor, "supervisor", "push",
      target.tree, target.head, authority, a.reviewId, target.targetId);
    checkUnchanged(cwd, target);
    git(cwd, "-c", "remote.origin.mirror=false", "push", "--no-follow-tags", "--recurse-submodules=no",
      "origin", target.head + ":" + target.ref);
  }
  const after = readRemote(cwd, target);
  if (after.base !== before.base || after.revision !== target.head) hold("Remote branch did not match.");
  checkUnchanged(cwd, target);
  return { branch: target.branch, base: before.base, pushed: true, revision: target.head,
    alreadyPushed: before.revision === target.head };
}

const gh = async args => (await promisify(execFile)("gh", args, {
  timeout: 45000, encoding: "utf8", maxBuffer: 1024 * 1024,
  env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
})).stdout;

export async function readPullRequest(repository, { base, branch, revision }) {
  const fields = "url,state,headRefName,baseRefName,headRefOid,isCrossRepository";
  const data = JSON.parse(await gh(["pr", "list", "--repo", repository, "--head", branch,
    "--state", "open", "--limit", "100", "--json", fields]));
  const rows = data.filter(p => p.isCrossRepository === false && p.headRefName === branch);
  if (data.length >= 100 || rows.length > 1) hold("Ambiguous open pull request.");
  if (rows.length === 0) return;
  const [pr] = rows;
  const prefix = "https://github.com/" + repository + "/pull/";
  if (pr.baseRefName !== base) hold("The existing PR targets " + JSON.stringify(pr.baseRefName) +
    ". The default branch is " + JSON.stringify(base) + ".");
  if (pr.headRefOid !== revision) hold("The existing PR head differs from " + revision + ".");
  if (pr.state !== "OPEN" ||
      !pr.url.toLowerCase().startsWith(prefix.toLowerCase()) || !/^\d+$/.test(pr.url.slice(prefix.length))) {
    hold("The open pull request is outside the selected repository or has an invalid URL.");
  }
  return pr.url;
}

// Do not echo raw CLI arguments, credentials or the proposed PR body.
export function publicationError(pushed, error) {
  const prefix = "Push confirmed for " + pushed.branch + " at " + pushed.revision + ". ";
  if (error instanceof PublicationHold) return new Error(prefix + error.message);
  const details = String(error?.stderr ?? "");
  if (error?.code === "ENOENT") return new Error(prefix + "GitHub CLI is unavailable.");
  if (/auth login|bad credentials|authentication|HTTP 401/i.test(details)) {
    return new Error(prefix + "GitHub CLI authentication is required.");
  }
  if (/no commits between|no commits to create/i.test(details)) {
    return new Error(prefix + "GitHub found no commits between these branches.");
  }
  if (/permission|forbidden|resource not accessible|HTTP 403/i.test(details)) {
    return new Error(prefix + "GitHub refused access to this repository or pull request.");
  }
  if (/timed? ?out|network|rate limit|connection|HTTP 5\d\d/i.test(details) ||
      error?.killed || error?.code === "ETIMEDOUT") {
    return new Error(prefix + "The GitHub request was interrupted. Retry publish_accepted to verify the PR.");
  }
  return new Error(prefix + "GitHub CLI could not confirm the PR. Check repository access and branch settings.");
}

export async function publishAccepted(project, service, { title, body }) {
  const target = cleanBranch(project.cwd);
  const repository = githubRepository(target.url);
  const pushed = await pushAccepted(project, service, target.targetId);
  try {
    let pullRequest = await readPullRequest(repository, pushed);
    if (!pullRequest) {
      await confirmed(project, target);
      const remote = readRemote(project.cwd, target);
      if (remote.base !== pushed.base || remote.revision !== pushed.revision) hold("Remote moved.");
      let creationError;
      try {
        await gh(["pr", "create", "--repo", repository, "--head", pushed.branch, "--base", pushed.base,
          "--title=" + title, "--body=" + body]);
      } catch (error) { creationError = error; }
      pullRequest = await readPullRequest(repository, pushed);
      if (!pullRequest && creationError) throw creationError;
    }
    const remote = readRemote(project.cwd, target);
    if (!pullRequest) hold("No matching open PR after creation. Retry publish_accepted to check for a delayed response.");
    if (remote.revision !== pushed.revision || remote.base !== pushed.base) hold("Remote branch or default base changed.");
    checkUnchanged(project.cwd, target);
    return { ...pushed, pullRequest };
  } catch (error) {
    throw publicationError(pushed, error);
  }
}
