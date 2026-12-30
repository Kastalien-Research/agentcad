// Local user recovery only. A worker response, sender absence or timeout
// never authorizes this operation. This cannot sign a terminal update.
import { execFileSync } from "node:child_process";
import { randomUUID, sign } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { projectLocation, supervisorSession } from "../../plugins/unicomplex-impact/project.mjs";
import { connectHub } from "../../plugins/unicomplex-impact/hub.mjs";
import { hostKey } from "../workers/host.mjs";
import { authority } from "./key.mjs";

const [directory, impactId] = process.argv.slice(2);
if (process.platform !== "darwin" || !process.stdin.isTTY || !process.stdout.isTTY || !directory || !impactId) {
  throw new Error("Run from the operator’s macOS terminal with the enrolled project directory and impact ID.");
}
const cwd = realpathSync(directory);
const { state } = projectLocation(cwd);
if (existsSync(process.env.UNICOMPLEX_HUB_TOKEN_FILE || join(state, "hub-token"))) {
  process.env.UNICOMPLEX_HUB_TOKEN = hostKey(cwd).token;
}
const { workspaceId, agentId, teamRunId, url } = await supervisorSession(cwd);
const hub = connectHub(url).data;
const who = { workspaceId, agentId };
const read = async () => (await hub("listImpacts", who)).impacts.find(i => i.impactId === impactId);
const impact = await read();
if (!impact?.respondedAt || impact.status !== "pending" || impact.severity !== "blocking" ||
    impact.targetAgentId === agentId) throw new Error("No outstanding response eligible for user clearance.");
const { messages } = await hub("readChannel", { ...who, problemId: impact.targetProblemId, limit: 30 });
console.log(JSON.stringify({ workspaceId, impact, messages }, null, 2));
const prompt = createInterface({ input: process.stdin, output: process.stdout });
let note;
try {
  note = (await prompt.question("Why is the sender unavailable and why is this response sufficient? ")).trim();
  if (!note || await prompt.question("Clear only this impact? Type CLEAR to continue. ") !== "CLEAR") {
    throw new Error("Cancelled. The hold remains.");
  }
} finally { prompt.close(); }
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
const signed = JSON.stringify({ version: "uc.operator-clearance/1", ...who, teamRunId, commandId,
  reviewedAt, expires: reviewedAt + 60000, update });
const signature = sign(null, Buffer.from(signed), authority(cwd).key).toString("hex");
await hub("acknowledgeImpact", { ...who, ...update, completion: { signed, signature },
  command: { id: commandId, teamRunId } });
const saved = await read();
if (saved?.status !== "acknowledged" || saved.clearedBy !== agentId || saved.clearanceNote !== note) {
  throw new Error("Clearance could not be verified. Check the workspace event log.");
}
console.log("Confirmed user clearance", impactId, saved.acknowledgedAt);
