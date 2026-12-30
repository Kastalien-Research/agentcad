// Compare the exact local graph to fresh origin branch tips. A local
// remote-tracking branch, tag or an unverified assertion cannot exclude a
// commit from this check. Refresh missing commit objects without updating refs.
import { execFileSync } from "node:child_process";
import { acceptedParent, destination } from "./accepted.mjs";

const oid = /^[0-9a-f]{40}$/;
const zero = "0".repeat(40);
const hold = reason => { throw new Error("Outgoing history held. " + reason); };

function git(cwd, args, input = "") {
  try {
    return execFileSync("/usr/bin/git", ["--no-replace-objects", ...args], {
      cwd, input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30000, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
    }).trimEnd();
  } catch { hold("Could not verify " + args[0] + " against origin."); }
}

export function outgoing(cwd, target, previous) {
  if (!oid.test(target.head) || destination(cwd).targetId !== target.targetId) hold("The destination changed.");
  const remote = git(cwd, ["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]).split("\n");
  const branch = remote.find(line => line.startsWith("ref: refs/heads/") && line.endsWith("\tHEAD"));
  if (!branch || branch.slice(5, -5) === target.ref || /^(?:main|master)$/i.test(target.branch)) {
    hold("A feature branch is required.");
  }
  const entries = remote.map(line => line.split("\t")).filter(([id, name]) => oid.test(id) && name?.startsWith("refs/heads/"));
  const advertised = entries.find(([, name]) => name === target.ref)?.[0] ?? zero;
  if (previous !== undefined && advertised !== previous) hold("Remote branch changed during publication.");
  // A remote merge can advance the default branch while this checkout
  // is busy. Fetch missing default/feature objects only. Do not hydrate
  // every teammate's branch, update tracking refs, tags or FETCH_HEAD.
  const refs = [...new Set(entries.map(([id]) => id))];
  if (!refs.length) hold("Missing origin history.");
  const local = () => git(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], refs.join("\n") + "\n")
    .split("\n").filter(line => line.endsWith(" commit")).map(line => line.split(" ")[0]);
  let roots = local();
  const base = entries.find(([, name]) => name === branch.slice(5, -5))?.[0];
  if (!base) hold("Missing default branch tip.");
  const needed = [...new Set([base, advertised])].filter(id => id !== zero && !roots.includes(id));
  if (needed.length) {
    git(cwd, ["fetch", "--quiet", "--no-tags", "--no-prune", "--no-prune-tags", "--no-write-fetch-head",
      "--no-auto-maintenance", "--no-write-commit-graph", "--no-recurse-submodules", "--refmap=", "origin", ...needed]);
    roots = local();
    if (needed.some(id => !roots.includes(id))) hold("Fetch did not supply the advertised origin history.");
  }
  if (roots.some(id => !oid.test(id))) hold("Invalid remote revision.");
  if (advertised !== zero && (!roots.includes(advertised) ||
      git(cwd, ["merge-base", advertised, target.head]) !== advertised)) hold("The remote branch advanced or diverged.");
  const input = [target.head, ...roots.map(id => "^" + id)].join("\n") + "\n";
  const result = git(cwd, ["rev-list", "--topo-order", "--stdin"], input);
  const commits = result ? result.split("\n") : [];
  if (commits.some(id => !oid.test(id))) hold("Invalid local commit.");
  if (commits.length && git(cwd, ["rev-parse", "--is-shallow-repository"]) !== "false") hold("Incomplete local history.");
  return commits;
}

// The separate current approval authorizes only the exact tip. During
// preflight the base has no such exemption. Check every outgoing parent.
export async function checkOutgoing(project, target, pub, { tip, previous } = {}) {
  const revisions = outgoing(project.cwd, target, previous).filter(id => id !== tip);
  if (!revisions.length) return;
  const { problems } = await project.hub("listProblems", { agentId: project.agentId,
    workspaceId: project.workspaceId, status: "resolved" });
  const missing = revisions.filter(id => !problems.some(p => p.output?.revision === id &&
    acceptedParent(project.state, pub, project, p, id, target.targetId)));
  if (missing.length) hold("These commits lack a verified acceptance or proof they are on origin. " +
    missing.slice(0, 12).join(", ") + (missing.length > 12 ? " and " + (missing.length - 12) + " more." : ""));
}
