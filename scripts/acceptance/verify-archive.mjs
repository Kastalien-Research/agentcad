// Read an existing v1 live export. It cannot authorize this checkout.
// No private keys, client launches, database changes or synthetic pass.
import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { verified, verifiedRenewal } from "../../plugins/unicomplex-impact/verifier.mjs";
import { retainedProof } from "../enforcement/review-proof.mjs";

if (process.argv.length !== 3) throw new Error("Supply a private v1 readback.json export.");
const saved = JSON.parse(readFileSync(process.argv[2], "utf8"));
const pub = createPublicKey({ key: Buffer.from(saved.publicKey, "hex"), format: "der", type: "spki" });
const claim = verified(pub, saved.completion);
const output = claim.update.output;
assert.equal(claim.version, "uc.review/1");
assert.ok(claim.approved && claim.directUse);
assert.notEqual(claim.reviewer, claim.implementer);
assert.equal(claim.reviewer, saved.report.provider);
assert.equal(output.revision, saved.report.revision);
assert.equal(output.revision, saved.receipt.selected.candidate.revision);
assert.equal(output.pin, saved.receipt.selected.pin);
assert.equal(output.attempt, saved.receipt.selected.candidate.attempt);
assert.throws(() => retainedProof({}, pub, saved), /current signed Hub completion/);
const changed = structuredClone(saved);
const seal = changed.completion.signature;
changed.completion.signature = (seal.startsWith("0") ? "1" : "0") + seal.slice(1);
assert.throws(() => retainedProof({}, pub, changed), /Independent verifier unavailable/);
assert.throws(() => verifiedRenewal(pub, changed.completion), /renewal signature did not match/);
console.log(JSON.stringify({ revision: output.revision, version: claim.version,
  implementer: claim.implementer, reviewer: claim.reviewer, signatureMatchesArchive: true,
  currentRecovery: "held", alteredSignature: "held", product: "UNVERIFIED" }));
