// Independent live readback. Nothing in this module grants authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { publicAuthority, verified } from "../../plugins/unicomplex-impact/verifier.mjs";
import { digest } from "./files.mjs";

export function inspectReview(problem, record, source) {
  const { pub, socket } = publicAuthority(process.env.UC_TRIAL_PUBLIC_DESCRIPTOR);
  const claim = verified(pub, problem.completion);
  const inspection = verified(pub, record.envelope);
  assert.equal(claim.version, "uc.review/2");
  assert.equal(inspection.version, "uc.inspection/2");
  assert.equal(inspection.id, problem.output.reviewId);
  assert.equal(inspection.id, claim.reviewId);
  assert.deepEqual(inspection.report, record.report);
  assert.equal(inspection.attempt, problem.output.attempt);
  assert.equal(inspection.pin, problem.output.pin);
  assert.equal(inspection.tree, problem.output.tree);
  assert.equal(inspection.agentId, problem.assignedTo);
  const db = new DatabaseSync(join(dirname(socket), "reviews.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT body,seal,packet FROM inspections WHERE id=?").get(inspection.id);
    assert.equal(row.body, record.envelope.signed);
    assert.equal(row.seal, record.envelope.signature);
    const { packet, reports } = JSON.parse(row.packet);
    assert.equal(digest(reports), claim.reviewDigest);
    assert.equal(digest(packet.evidence), claim.evidenceDigest);
    assert.equal(packet.task, source + "\nAssignment\n" + problem.description);
    assert.equal(packet.evidence.tree, problem.output.tree);
    assert.equal(packet.evidence.revision, problem.output.revision);
    assert.ok(reports.every(r => r.approved && r.evidenceSha256 === claim.evidenceDigest &&
      r.taskSha256 === createHash("sha256").update(packet.task).digest("hex") &&
      r.artifactSha256 === createHash("sha256").update(packet.artifact).digest("hex")));
    assert.deepEqual(reports.map(r => r.provider), claim.providers);
    if (!claim.familyPinned) assert.deepEqual(new Set(claim.providers), new Set(["claude", "codex"]));
    assert.equal(inspection.manifestId, packet.evidence.manifestId);
    assert.equal(inspection.manifestId, record.evidence.manifestId);
    const facts = packet.evidence.observations.filter(f => f.check);
    assert.ok(facts.length > 0);
    assert.equal(facts.length, record.evidence.observations.length);
    for (const fact of facts) {
      const measured = record.evidence.observations.find(o => o.check === fact.check);
      assert.ok(measured);
      assert.notEqual(fact.observation.trial, measured.observation.trial);
      assert.equal(fact.observation.value, "PASS");
      assert.equal(fact.source, source);
      assert.deepEqual(fact.actual, measured.actual);
      assert.deepEqual(fact.expected, measured.expected);
      if (fact.conditions) {
        assert.deepEqual(fact.conditions, measured.conditions);
        assert.deepEqual(fact.controls.map(c => c.observation.value), ["PASS", "FAIL"]);
        assert.deepEqual(fact.controls.map(c => c.observation.reason), [null, "mismatch"]);
        assert.equal(fact.wire.exit, fact.conditions.exit);
        assert.equal(fact.wire.inputId, measured.wire.inputId);
        assert.deepEqual(fact.wire.environment, measured.wire.environment);
        assert.equal(fact.wire.sourceId, measured.wire.sourceId);
        for (const [i, c] of fact.controls.entries()) {
          assert.ok(c.weakPassed);
          assert.equal(c.wire.exit, fact.conditions.exit);
          assert.equal(c.wire.inputId, measured.controls[i].wire.inputId);
          assert.deepEqual(c.wire.environment, measured.controls[i].wire.environment);
          assert.equal(c.wire.sourceId, measured.controls[i].wire.sourceId);
          assert.notEqual(c.observation.trial, measured.controls[i].observation.trial);
        }
      } else {
        assert.deepEqual(fact.controls.map(c => c.observation.value), ["PASS", "FAIL", "FAIL"]);
        assert.deepEqual(fact.controls.map(c => c.observation.reason), [null, "missing", "mismatch"]);
      }
    }
    const saved = db.prepare("SELECT envelope FROM completions WHERE id=?").get(inspection.id);
    assert.deepEqual(JSON.parse(saved.envelope), problem.completion);
  } finally { db.close(); }
}
