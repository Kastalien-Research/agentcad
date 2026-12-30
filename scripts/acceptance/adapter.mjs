// Isolated review only. No host state, credentials or persistent inputs.
import { createInterface } from "node:readline";
import { decide } from "./policy.mjs";

for await (const line of createInterface({ input: process.stdin })) {
  let input;
  try { input = JSON.parse(line); } catch { /* malformed projection */ }
  console.log(JSON.stringify(decide(input)));
}
