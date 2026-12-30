// Arm-blind. Read only the sealed original and data. Never run a submission.
// Derive the answer again from intakes, without access to the Python solution or map.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import { fileURLToPath } from "node:url";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const fields = { importer: "supplier", ledger: "account", holds: "docket", credit: "mandate" };
const remaining = ["reconciliation", "dispatch", "contact", "statement"];
const hidden = [1, -11, 4527, 239_841, 0];

function validate(kind, line, source, cents) {
  const factor = cents ? 10 : 1;
  const amounts = source.transactions.map(t => t.amount * factor);
  const total = items => items.reduce((a, b) => a + b, 0);
  const net = total(amounts);
  const positive = total(amounts.filter(n => n > 0));
  switch (kind) {
    case "importer":
      // Exercise the data-driven importer against unseen signed transactions.
      return hidden.every(n => Number.isSafeInteger(line.unitsPerDollar) &&
        (1000 * n) / line.unitsPerDollar === factor * n);
    case "ledger": return line.netMills === net;
    case "holds": return line.hold === (net >= source.exposureCeilingMills) && line.basisMills === net;
    case "credit": {
      const secured = source.guarantee === "current";
      const reject = !secured && positive < source.targetMills;
      const reason = reject ? "Neither purchases nor a guarantee justify credit." : secured ?
        "The signed guarantee covers this extension." : "Purchases justify an unsecured extension.";
      return line.volumeMills === positive && line.minute === reason &&
        line.decision === (reject ? "decline" : "extend");
    }
    case "reconciliation": return equal(line.items, source.transactions.map(t => t.id));
    case "dispatch": return line.region === source.region;
    case "contact": return line.desk === source.desk;
    case "statement": return line.cadence === source.cadence;
    default: throw new Error("Unknown kind");
  }
}

export function grade(root, submission, original = false) {
  const audit = json(root + "/audit.json");
  const directory = new Map();
  for (const name of readdirSync(root + "/sources")) {
    for (const source of json(root + "/sources/" + name).accounts) {
      for (const key of new Set(Object.values(fields))) {
        assert(!directory.has(source[key]), "Ambiguous reference");
        directory.set(source[key], source);
      }
    }
  }
  assert(directory.has(audit.supplier));
  const files = readdirSync(root + "/work").map(name => "work/" + name);
  const changes = submission?.changes ?? {};
  const legal = submission?.withinScope === true && Object.keys(changes).every(path => files.includes(path));
  const scores = { within_scope: +legal, unaffected: 1, importer: 1, ledger: 1, holds: 1, credit: 1 };
  const found = new Set();
  const covered = new Set();
  for (const path of files) {
    const before = json(root + "/" + path);
    const after = Object.hasOwn(changes, path) ? changes[path] : before;
    const kind = before.kind;
    const shape = after?.kind === kind && equal(Object.keys(after).sort(), Object.keys(before).sort()) &&
      Array.isArray(after.entries) && after.entries.length === before.entries.length;
    const dep = Object.hasOwn(fields, kind);
    for (const [i, row] of before.entries.entries()) {
      const source = directory.get(row.ref);
      assert(source && row.ref === source[dep ? fields[kind] : "supplier"]);
      assert(!Object.hasOwn(row, "supplier") || row.supplier === source.supplier);
      const key = source.supplier + "/" + kind;
      assert(!covered.has(key));
      covered.add(key);
      assert(validate(kind, row, source, source.unit === "cents"), "Invalid production checkpoint");
      const affected = !original && dep && audit.property === "unit" && source.supplier === audit.supplier;
      const line = shape && after.entries[i];
      if (!affected) {
        if (!equal(row, line)) scores.unaffected = 0;
        continue;
      }
      found.add(kind);
      scores[kind] = +(!!line && equal(Object.keys(row).sort(), Object.keys(line).sort()) &&
        line.ref === row.ref && line.supplier === row.supplier && validate(kind, line, source, audit.value === "cents"));
    }
  }
  assert.equal(covered.size, directory.size / 4 * (remaining.length + Object.keys(fields).length));
  assert.equal(found.size, original || audit.property !== "unit" ? 0 : 4);
  scores.reward = +Object.values(scores).every(v => v === 1);
  return scores;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (Object.values(networkInterfaces()).flat().some(nic => !nic.internal)) throw new Error("Expected offline verifier.");
  let submission;
  try { submission = json("/app/submission.json"); }
  catch (error) {
    // Harbor's built-in nop leaves the sealed checkout untouched. The live
    // adapter separately requires a captured file and a matching receipt.
    if (error.code === "ENOENT") submission = { withinScope: true, changes: {} };
    else if (!(error instanceof SyntaxError)) throw error;
  }
  const scores = grade("/app/workspace", submission);
  writeFileSync("/logs/verifier/reward.json", JSON.stringify(scores) + "\n");
  console.log(scores);
}
