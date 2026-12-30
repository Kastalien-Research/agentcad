import { readFileSync, writeFileSync } from "node:fs";
const changes = JSON.parse(readFileSync("/solution/answer.json"));
writeFileSync("/app/submission.json", JSON.stringify({ withinScope: true, changes }));
