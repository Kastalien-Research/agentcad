// Public validation. No audit comparisons, inferred dependencies or reference answers.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const ids = new Set();
for (const name of readdirSync("sources")) {
  for (const source of read("sources/" + name).accounts) {
    for (const key of ["supplier", "account", "mandate", "docket"]) ids.add(source[key]);
  }
}
const text = v => typeof v === "string" && v.length > 0;
const id = v => ids.has(v);
const number = Number.isSafeInteger;
const types = {
  importer: { unitsPerDollar: n => number(n) && n > 0 },
  ledger: { netMills: number },
  holds: { basisMills: number, hold: v => typeof v === "boolean" },
  credit: { volumeMills: number, decision: v => ["extend", "decline"].includes(v), minute: text },
  reconciliation: { items: v => Array.isArray(v) && v.every(text) },
  dispatch: { region: text }, contact: { desk: text }, statement: { cadence: text },
};
for (const name of readdirSync("work")) {
  const { kind, entries } = read("work/" + name);
  assert(Object.hasOwn(types, kind) && Array.isArray(entries) && entries.length === 2, name);
  assert(new Set(entries.map(e => e.ref)).size === entries.length, name);
  for (const entry of entries) {
    const fields = { ref: id, ...types[kind], ...("supplier" in entry ? { supplier: id } : {}) };
    assert.deepEqual(Object.keys(entry).sort(), Object.keys(fields).sort(), name);
    for (const [key, valid] of Object.entries(fields)) assert(valid(entry[key]), name + " " + key);
  }
}
console.log("Records are well formed.");
