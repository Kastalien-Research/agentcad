/** Served at the existing parallel-verification guide URI. */
export const PARALLEL_VERIFICATION_CONTENT = `# Compare competing explanations

Use one session to record the question, the evidence for each explanation
and the result. Omit \`thoughtNumber\` to get a fresh number for each entry.

1. Record the question and the observation that would distinguish the explanations.
2. Give each explanation a short name. Check them independently against the same evidence.
3. Record each result as a \`finding\`. Include its source and what would change your mind.
4. If a finding changes, append a correction with \`isRevision: true\` and
   \`revisesThought\` set to the original number.
5. Close with a \`synthesis\` and \`nextThoughtNeeded: false\`. State what remains uncertain.

For example, investigate a checkout delay by calling \`thoughtbox_execute\` with

\`\`\`javascript
async () => tb.thought({
  thoughtType: "question",
  thought: "Does the checkout delay come from the database or the payment provider?",
  nextThoughtNeeded: true
})
\`\`\`

Compare query timings and payment timings for the same requests. Submit one
finding per call, then link the synthesis to those findings by number.
`;
