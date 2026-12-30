// Trusted direct reads and the operator-approved SandVault application.
import { readTree, fileRequest } from "../acceptance/files.mjs";
import { checkChangedDependencies } from "./install.mjs";
import { exercise } from "./application.mjs";
export { exercise };

export function measureManaged(policy, snapshot) {
  checkChangedDependencies(policy, snapshot);
  const { checks } = fileRequest(policy.managedSource);
  if (!checks.length) throw new Error("Empty managed requirement.");
  const facts = checks.filter(c => c.expected).map(check => {
    const actual = readTree(snapshot.dir, snapshot.tree, check.path);
    const expected = check.expected.slice(1).join("");
    if (actual !== expected) throw new Error("Independent readback failed.");
    return { method: check.method, destination: check.path, expected, actual, tree: snapshot.tree };
  });
  // Preserve every literal as a mandatory additional check. Free-form text
  // is never satisfied by the presence of a file or a worker's own report.
  if (facts.length < checks.length || policy.applications.length) facts.push(...exercise(policy, snapshot));
  return facts;
}
