// Invoked only from the running verifier's controlling terminal. Clients
// cannot address this path through the review protocol or resume it later.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { connectHub } from "../../plugins/unicomplex-impact/hub.mjs";

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  throw new Error("Use the verifier operator's own terminal. No standalone clearance.");
}

export async function clearAbandoned(authority, impactId, prompt) {
  if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Terminal required.");
  authority.check();
  const { workspaceId, supervisor: agentId, teamRunId, hub: url } = authority.policy;
  if (!agentId) throw new Error("The operator has not designated a supervisor.");
  const hub = connectHub(url, authority.token()).data;
  const who = { workspaceId, agentId };
  const read = async () => (await hub("listImpacts", who)).impacts.find(i => i.impactId === impactId);
  const impact = await read();
  if (!impact?.respondedAt || impact.status !== "pending" || impact.severity !== "blocking" ||
      impact.targetAgentId === agentId) throw new Error("No outstanding response eligible for user clearance.");
  const { messages } = await hub("readChannel", { ...who, problemId: impact.targetProblemId, limit: 30 });
  console.log(JSON.stringify({ workspaceId, impact, messages }, null, 2));
  let note;
  try {
    note = (await prompt.question("Why is the sender unavailable and why is this response sufficient? ")).trim();
    if (!note || await prompt.question("Clear only this impact? Type CLEAR to continue. ") !== "CLEAR") {
      throw new Error("Cancelled. The hold remains.");
    }
  } finally { authority.check(); }
  // Require actual local owner authentication. Never accept a caller-supplied
  // authorization result, use a silent retry or create a task completion.
  execFileSync("/usr/bin/swift", ["-e", `
  import LocalAuthentication
  import Foundation
  let ctx = LAContext()
  let id = CommandLine.arguments.last!
  ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Clear a pending Unicomplex response " + id) {
    ok, _ in exit(ok ? 0 : 1)
  }
  dispatchMain()
  `, "--", impactId], { timeout: 120000, stdio: "inherit" });
  const commandId = randomUUID();
  const reviewedAt = Date.now();
  const update = { impactId, disposition: "cleared", note, respondedAt: impact.respondedAt };
  const fresh = await read();
  if (fresh?.status !== "pending" || fresh.respondedAt !== impact.respondedAt) throw new Error("The response changed.");
  const completion = await authority.request({ method: "owner", ...who, teamRunId, commandId,
    reviewedAt, expires: reviewedAt + 60000, update });
  await hub("acknowledgeImpact", { ...who, ...update, completion,
    command: { id: commandId, teamRunId } });
  const saved = await read();
  if (saved?.status !== "acknowledged" || saved.clearedBy !== agentId || saved.clearanceNote !== note) {
    throw new Error("Clearance could not be verified. Check the workspace event log.");
  }
  console.log("Confirmed user clearance", impactId, saved.acknowledgedAt);
}
