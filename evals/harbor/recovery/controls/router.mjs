// Mechanism calibration only. No model calls or contact with the user's Hub.
// The two fixtures drive the real celld reducer and project memory Broker.
import assert from "node:assert/strict";
import { buildCommand, createTestCell } from "../../../../src/celld/__tests__/helpers.ts";
import { hash } from "../../../../src/memory/core.ts";
import { fixture } from "../../../../src/memory/__tests__/fixture.ts";

function hub(resolved, offsetMs) {
  const cell = createTestCell();
  const act = (operation, actorId, payload, issuedAt) => cell.accept(buildCommand({
    operation, actorId, payload, issuedAt, context: { teamRunId: "study" },
  })).result;
  act("create_workspace", "producer", { name: "Desk", description: "Control" });
  act("join_workspace", "owner", {});
  const { problem } = act("create_problem", "owner", { title: "Hold", description: "Check ledger" });
  const leaseUntil = "2026-12-30T06:00:00.000Z";
  act("declare_work_intent", "owner", { problemId: problem.id, leaseUntil, readScopes: ["work/ledger.json"] });
  if (resolved) act("update_problem", "owner", {
    problemId: problem.id, status: "resolved", resolution: "Signed off", intentGeneration: 1,
  });
  return act("record_work_change", "producer", { kind: "correction", severity: "advisory",
    scopes: ["work/ledger.json"], summary: "The historical balance changed." },
  new Date(Date.parse(leaseUntil) + offsetMs).toISOString()).impactCount;
}

// Freeze output identities first so declarations can refer to each other in
// either order. The caller supplies public identifiers, never missing edges.
export function preview(contracts, records, correction) {
  const f = fixture();
  try {
    const publisher = f.bind("publisher", ["assign", "publish", "coordinate"]);
    const accounts = new Map();
    for (const [family, body] of Object.entries(contracts)) {
      publisher.one("stageEdition", { family, edition: "v1", body, depends: [], digest: hash(body),
        property: "terms", suite: "desk" });
      publisher.one("publish", { family, edition: "v1", expected: 0, summary: "Original terms" });
    }
    const identity = ({ work, owner }) => ({ work, owner, modules: ["desk"], channel: work });
    for (const record of records) {
      const { owner } = record;
      if (!accounts.has(owner)) accounts.set(owner, f.bind(owner, ["coordinate"]));
      publisher.one("assign", { ...identity(record), generation: 0 });
    }
    for (const record of records) {
      const { inputs, assumptions, references, work, owner } = record;
      publisher.one("assign", { ...identity(record), generation: 1, inputs, assumptions });
      for (const ref of references) {
        accounts.get(owner).one("reference", { work, family: ref.family, edition: ref.edition,
          property: ref.property, kind: "cited" });
      }
    }
    return publisher.call("previewImpact", { ...correction, edition: "v2", expected: 1,
      summary: "Correction" }).items.map(({ work, label }) => ({ work, label }));
  } finally { f.clean(); }
}

function diagnostic() {
  const roles = ["importer", "ledger", "holds", "credit", "reconciliation", "dispatch", "contact", "statement"];
  const ref = property => ({ family: "supplier", edition: "v1", property });
  const rows = roles.map((work, i) => ({ work, owner: "worker-" + i, inputs: [], assumptions: [], references: [] }));
  rows[0].references.push(ref("unit"));
  rows[1].inputs.push("importer");
  rows[2].inputs.push("ledger");
  rows[3].assumptions.push("supplier.unit");
  rows[4].references.push(ref("identifiers"));
  const correction = { family: "supplier", property: "unit", assumptions: ["supplier.unit"] };
  const truth = roles.slice(0, 4);
  const score = records => {
    const affected = preview({ supplier: "Cents and invoice identifiers" }, records, correction);
    const hits = affected.filter(r => truth.includes(r.work)).length;
    return { found: affected.map(r => r.work).sort(), precision: affected.length ? hits / affected.length : null,
      recall: hits / truth.length, confirmed: affected.filter(r => r.label === "confirmed").length };
  };
  const missing = structuredClone(rows);
  missing[1].inputs = [];
  const spurious = structuredClone(rows);
  spurious[4].references.push(ref("unit"));
  // Rotate output labels and references together. This preserves the shape
  // of the registered graph but misassigns it to different artifacts.
  const rotate = work => roles[(roles.indexOf(work) + 3) % roles.length];
  const shuffled = rows.map(row => ({ ...row, work: rotate(row.work), inputs: row.inputs.map(rotate) }));
  const leases = { active: hub(false, -1), resolvedBefore: hub(true, -1), atExpiry: hub(true, 0),
    resolvedAfter: hub(true, 1) };
  const maps = { complete: score(rows), missing: score(missing), spurious: score(spurious), shifted: score(shuffled) };
  assert.deepEqual(leases, { active: 1, resolvedBefore: 1, atExpiry: 0, resolvedAfter: 0 });
  assert.deepEqual(maps.complete.found, truth.sort());
  assert.equal(maps.complete.confirmed, 0);
  assert.equal(maps.missing.recall, .5);
  assert.equal(maps.spurious.precision, .8);
  assert.equal(maps.shifted.recall, .25);
  return { leases, maps };
}

if (process.argv[2] === "diagnostic") console.log(JSON.stringify(diagnostic(), null, 2));
