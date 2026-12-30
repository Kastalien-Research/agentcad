// Invoked only from the running verifier's controlling terminal. Clients
// cannot address this path through the review protocol or resume it later.
import { authenticateOwner } from "./owner-auth.mjs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { connectHub } from "../../plugins/unicomplex-impact/hub.mjs";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  throw new Error("Use the verifier operator's own terminal. No standalone clearance.");
}

export async function clearAbandoned(authority, impactId, prompt, action) {
  if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Terminal required.");
  if (!["clear", "withdraw"].includes(action)) throw new Error("Choose one recovery action.");
  const withdraw = action === "withdraw";
  authority.check();
  const { workspaceId, supervisor: agentId, teamRunId, hub: url } = authority.policy;
  if (!agentId) throw new Error("The operator has not designated a supervisor.");
  const hub = connectHub(url, authority.token()).data;
  const who = { workspaceId, agentId };
  const read = async () => (await hub("listImpacts", who)).impacts.find(i => i.impactId === impactId);
  const impact = await read();
  if (impact?.status !== "pending" || impact.severity !== "blocking" || !impact.detectedAt ||
      impact.targetAgentId === agentId || (withdraw ? !!impact.respondedAt : !impact.respondedAt)) {
    throw new Error(withdraw ? "No unanswered report eligible for withdrawal." : "No outstanding response eligible for clearance.");
  }
  const { messages } = await hub("readChannel", { ...who, problemId: impact.targetProblemId, limit: 30 });
  console.log(JSON.stringify({ workspaceId, impact, messages }, null, 2));
  let note;
  try {
    const question = withdraw ? "Why is the sender unavailable and why does this unanswered objection no longer apply? " :
      "Why is the sender unavailable and why is this response sufficient? ";
    note = (await prompt.question(question)).trim();
    const confirmation = action.toUpperCase();
    if (!note || await prompt.question("Type " + confirmation + " to " + action + " only this impact. ") !== confirmation) {
      throw new Error("Cancelled. The hold remains.");
    }
  } finally { authority.check(); }
  // Require actual local owner authentication. Never accept a caller-supplied
  // authorization result, use a silent retry or create a task completion.
  authenticateOwner((withdraw ? "Withdraw an unanswered Unicomplex objection " : "Clear a pending Unicomplex response ") + impactId);
  const commandId = randomUUID();
  const reviewedAt = Date.now();
  const update = withdraw ? { impactId, disposition: "withdrawn", note, detectedAt: impact.detectedAt } :
    { impactId, disposition: "cleared", note, respondedAt: impact.respondedAt };
  const fresh = await read();
  if (fresh?.status !== "pending" || fresh.detectedAt !== impact.detectedAt || fresh.respondedAt !== impact.respondedAt) {
    throw new Error("The objection or its response changed.");
  }
  const completion = await authority.request({ method: "owner", ...who, teamRunId, commandId,
    reviewedAt, expires: reviewedAt + 60000, update });
  await hub("acknowledgeImpact", { ...who, ...update, completion,
    command: { id: commandId, teamRunId } });
  const saved = await read();
  if (withdraw) {
    if (saved?.status !== "withdrawn" || saved.withdrawnBy !== agentId || saved.withdrawalNote !== note ||
        saved.respondedAt || saved.clearedBy) throw new Error("Withdrawal could not be verified. Check the workspace event log.");
    console.log("Confirmed owner withdrawal", impactId, saved.withdrawnAt);
    return;
  }
  if (saved?.status !== "acknowledged" || saved.clearedBy !== agentId || saved.clearanceNote !== note) {
    throw new Error("Clearance could not be verified. Check the workspace event log.");
  }
  console.log("Confirmed user clearance", impactId, saved.acknowledgedAt);
}
