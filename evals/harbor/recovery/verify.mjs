// Before dispatch check every old and repaired record with a second implementation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { grade } from "./grade.mjs";

for (const task of process.argv.slice(2)) {
  const read = path => JSON.parse(readFileSync(task + "/" + path, "utf8"));
  const root = task + "/environment/workspace";
  const { nodes } = read("graph.json");
  const changes = read("solution/answer.json");
  const asIs = { withinScope: true, changes: {} };
  assert.deepEqual(Object.keys(changes).sort(), Object.values(nodes).sort());
  assert.equal(grade(root, asIs, true).reward, 1);
  assert.equal(grade(root, asIs).reward, +!Object.keys(nodes).length);
  assert.equal(grade(root, { withinScope: true, changes }).reward, 1);
  for (const [role, path] of Object.entries(nodes)) {
    const partial = { ...changes };
    delete partial[path];
    const scores = grade(root, { withinScope: true, changes: partial });
    assert.equal(scores.reward, 0);
    assert.equal(scores[role], 0);
  }
}
