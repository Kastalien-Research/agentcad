// Every disposable trial that uses completion must have a separate verifier.
// Never inherit a standing deployment or copy credentials into a fixture.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { ask, publicAuthority } from "../../plugins/unicomplex-impact/verifier.mjs";

const path = process.env.UC_TRIAL_PUBLIC_DESCRIPTOR;
if (!path) throw new Error("Set UC_TRIAL_PUBLIC_DESCRIPTOR to the verifier's public trial descriptor before starting a live trial.");
const authority = publicAuthority(path);
export const trialPin = authority.publicFile;

export async function confirmTrial(project) {
  const { workspaceId, teamRunId, url: hub, cwd } = project;
  const base = execFileSync("git", ["--no-replace-objects", "rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  console.log("Disposable trial project", cwd);
  console.log("Disposable trial binding", JSON.stringify({ workspaceId, teamRunId, hub, base, supervisor: project.agentId }));
  if (process.stdin.isTTY && process.env.UC_TRIAL_BIND_INTERACTIVELY === "1") {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { await prompt.question("Press Return when the independent verifier has confirmed the trial binding. "); }
    finally { prompt.close(); }
  }
  const challenge = randomUUID();
  const { record } = await ask(authority, { method: "binding", challenge });
  if (record.challenge !== challenge || record.workspaceId !== workspaceId || record.teamRunId !== teamRunId ||
      record.hub !== hub || record.base !== base) throw new Error("Independent trial verifier binding differs.");
}
