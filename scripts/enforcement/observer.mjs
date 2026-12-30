// These secondary measurements are owned by the independent verifier.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { runner } from "../acceptance/runner.mjs";
import { digest } from "../acceptance/files.mjs";
import { checkChangedDependencies } from "./install.mjs";
import { exercise } from "./application.mjs";
export { exercise };

// Application output can contain clocks or generated identifiers. Keep
// both complete readbacks locally. Show the point of divergence without
// returning an entire guest log as orchestrator context. Only the required
// checks decide whether the candidate actually qualifies.
export function compareApplications(before, after) {
  if (before.length !== after.length) throw new Error("Application set changed.");
  const differences = [];
  for (const [index, { stdout, ...context }] of after.entries()) {
    const { stdout: previous, ...original } = before[index];
    if (!equal(context, original)) throw new Error("Application identity, source, arguments or tree changed.");
    if (!previous?.trim() || !stdout?.trim()) throw new Error("Empty application readback.");
    if (previous === stdout) continue;
    let offset = 0;
    while (previous[offset] === stdout[offset]) offset++;
    const excerpt = text => ({ length: text.length, digest: digest(text),
      text: text.slice(Math.max(0, offset - 48), offset + 144) });
    differences.push({ entry: context.entry, index, offset,
      reviewed: excerpt(previous), current: excerpt(stdout) });
  }
  return { previousApplications: before, applications: after, differences };
}

// Repeat the real runner's complete measurement on a new database owned by
// the verifier. Neither caller-supplied trials nor an uploaded policy can
// establish eligibility. The independent run never ranks or accepts.
export function measureManaged(policy, snapshot, plan, replay) {
  checkChangedDependencies(policy, snapshot);
  const state = mkdtempSync(join(policy.state, "qualification-"));
  let control;
  try {
    const request = join(state, "request.txt");
    writeFileSync(request, policy.managedSource, { flag: "wx", mode: 0o600 });
    const workers = new Map();
    control = runner({ cwd: snapshot.dir, state, teamRunId: policy.teamRunId, workspaceId: policy.workspaceId,
      sourceArgs: ["--request", request, digest(policy.managedSource)] }, workers, replay);
    if (policy.managedChecks && !equal(policy.managedChecks, plan?.checks)) throw new Error("Operator controls differ.");
    if (plan?.checks) control.propose({ pin: control.pin, checks: plan.checks });
    if (!equal(control.measurementPlan(), plan)) throw new Error("Independent measurement plan differs.");
    const w = { id: randomUUID(), pin: control.pin, sourceId: control.sourceId, base: snapshot.base,
      reviewed: snapshot.tree, writeScopes: snapshot.changed };
    workers.set(w.id, w);
    if (!control.ready(w)) throw new Error("Independent controls did not qualify every check.");
    control.measure(w, { head: snapshot.tree });
    const facts = control.evidence(w);
    if (!facts?.length || facts.some(f => f.attempt !== w.attempt || f.pin !== w.pin || f.revision !== snapshot.tree)) {
      throw new Error("The independently measured tree is ineligible.");
    }
    if (policy.applications?.length) facts.push(...exercise(policy, snapshot, plan));
    return facts;
  } finally {
    control?.close();
    rmSync(state, { recursive: true, force: true });
  }
}
