// Restores the pre-publication enforcement point of the old Hub presence
// hook. A recent file or a model's assurance cannot clear the gate. Check
// the receipt saved by the Hub against this enrollment and the Git tree.
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectLocation } from "./project.mjs";

const missing = "UNVERIFIED. Use the managed host to exercise this output, review_worker and finish_worker. " +
  "Publish only the tree covered by the independent review.";
function check(p, actor, key, tree) {
  if (p.status !== "resolved" && p.status !== "closed") return false;
  const { signed, signature } = p.completion ?? {};
  if (!signed || !signature || !verify(null, Buffer.from(signed), key, Buffer.from(signature, "hex"))) return false;
  const receipt = JSON.parse(signed);
  return receipt.version === "uc.review/1" && receipt.workspaceId === actor.workspaceId &&
    receipt.teamRunId === actor.teamRunId && receipt.agentId === p.assignedTo &&
    (receipt.supervisor === actor.agentId || receipt.agentId === actor.agentId) &&
    receipt.update.problemId === p.id && receipt.directUse && receipt.approved &&
    receipt.update.output.tree === tree && receipt.update.output.attempt === p.output?.attempt;
}

export async function completionHold({ cwd, action, actor }) {
  const { workspaceId, agentId } = actor;
  const { problems } = await actor.hub("listProblems", { workspaceId, agentId });
  const open = problems.filter(p => p.assignedTo === agentId && p.status === "in-progress");
  // Stopping a turn is distinct from completing a task. Leave an interrupted
  // or held assignment open. Terminal writes are checked in the cell itself.
  if (action === "stop") return null;
  if (open.length) return missing + " Active assignments " + open.map(p => p.id).join(", ");
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }).trim();
  const tree = action === "commit" ? git("write-tree") : git("rev-parse", "--verify", "HEAD^{tree}");
  if (git("diff", "--no-ext-diff", "--no-textconv", "--name-only", tree, "--") ||
      git("ls-files", "--others", "--exclude-standard")) return missing;
  const file = join(projectLocation(cwd).state, "verification", "review-key.json");
  const key = createPublicKey({ key: Buffer.from(JSON.parse(readFileSync(file)).publicKey, "hex"),
    format: "der", type: "spki" });
  return problems.some(p => check(p, actor, key, tree)) ? null : missing;
}
