// Replay the independent verifier on captured JSON. No guest program is loaded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { grade } from "./grade.mjs";

const read = path => JSON.parse(readFileSync(path, "utf8"));
for (const { root, submission, scores } of read(0)) {
  assert.deepEqual(grade(root, read(submission)), scores);
}
