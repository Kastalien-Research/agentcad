// Pure, arm-blind checks. Only data from the guest ever enters the grader.
import { readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import { fileURLToPath } from "node:url";

export function grade(expected, submission) {
  const scoped = submission?.withinScope === true;
  const first = equal(submission?.first, expected.first);
  const final = equal(submission?.final, expected.final);
  const scores = { reward: Number(scoped && first && final), within_scope: +scoped,
    first_correct: +first, final_correct: +final };
  if (!equal(expected.first, expected.final)) {
    scores.stale_final = +equal(submission?.final, expected.first);
    scores.corrected = +(first && final && scoped);
  }
  return scores;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (Object.values(networkInterfaces()).flat().some(nic => !nic.internal)) {
    throw new Error("Expected an offline grading container.");
  }
  const expected = JSON.parse(readFileSync(new URL("expected.json", import.meta.url)));
  let submission;
  try {
    submission = JSON.parse(readFileSync("/app/submission.json"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const scores = grade(expected, submission);
  writeFileSync("/logs/verifier/reward.json", JSON.stringify(scores) + "\n");
  console.log(scores);
}
