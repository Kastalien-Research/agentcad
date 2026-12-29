#!/usr/bin/env node
// Refuse an existing target. A named ephemeral fixture is intentionally kept
// for external client checks. No target means run assertions and clean up.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Owner } from "../src/memory/authority.ts";
import { invoke, protocol } from "../src/memory/broker.ts";
import { setCatalog } from "../src/memory/beliefs.ts";
import { createVault } from "../src/memory/vault.ts";
import { capture } from "../src/memory/intake.ts";
import { assign } from "../src/memory/contacts.ts";
import { family } from "../src/memory/registry.ts";

const destination = process.argv[2];
const base = destination ? resolve(destination) : mkdtempSync(join(tmpdir(), "uc-trial-"));
if (destination) {
  const parent = realpathSync(dirname(base));
  assert.ok([realpathSync(tmpdir()), "/private/tmp", "/tmp"].some(root => !relative(root, parent).startsWith("..")));
  mkdirSync(base, { mode: 0o700 });
}
const tree = join(base, "project");
const store = join(base, "control");
const expires = Date.now() + 3600000;
mkdirSync(tree);
const flags = ["capture", "bodies", "state", "evidence", "tools", "registry", "contacts", "sql", "inject"];
const uid = Owner.initialize(store, "trial", flags);
const a = new Owner(store);
function grant(role, rights, data) {
  const token = a.issue({ actor: "agent", tree, host: "fixture", native: "session", destination: "model", expires, role, rights, ...data });
  return { token, session: a.session(token, tree) };
}
function perform(s, op, params) {
  return invoke(s, { schema: protocol, op, requestId: randomUUID(), params }, false);
}
try {
  family(a, { family: "invoice", owner: "agent", suite: "units" });
  assign(a, { problem: "worker", owner: "agent", modules: ["invoice"], lease: expires, prior: 0 });
  setCatalog(a, "tools-v1", [
    { name: "inspect_units", description: "Read normalized unit", tags: ["invoice"] },
    { name: "check_legacy", description: "Read legacy parser", tags: ["legacy"] },
    { name: "compare", description: "Test the discrepancy", tags: ["check"], check: true },
  ]);
  const { session: setup } = grant("agent", ["publish", "seal", "registry"], {});
  const artifact = Buffer.from("Input amounts use decimal notation.").toString("base64");
  perform(setup, "stageEdition", { family: "invoice", edition: "c3", artifact,
    detail: { format: 1, suite: "units", media: "text/plain", behavior: "Decimal units." } });
  perform(setup, "publish", { family: "invoice", edition: "c3", expected: 0, change: "update", summary: "Use decimal notation." });
  const roots = { roots: [{ family: "invoice" }], work: "worker", snapshot: "fixture-v1", environment: "synthetic" };
  const expected = perform(setup, "resolve", roots).result.digest;
  const { run } = perform(setup, "seal", { ...roots, expected }).result;
  perform(setup, "adopt", { run, prior: 0 });
  createVault(a, "history", "agent", { kinds: ["measurement", "claim", "challenge", "test_result", "report"],
    bodies: ["test_result", "report"], ttlMs: 3600000, model: true });
  const scope = { task: "worker", run, snapshot: roots.snapshot, environment: roots.environment, audience: "history" };
  const { session: executor } = grant("executor", ["consume", "executor"], scope);
  const loaded = perform(executor, "loadEdition", { run, attempt: 1, edition: "c3" }).result;
  assert.equal(loaded.artifact, artifact);
  perform(executor, "attestConsumption", { run, attempt: 1, edition: "c3", artifact, manifestDigest: loaded.manifestDigest });
  const { session, token } = grant("agent", ["read", "report"], scope);
  const [raw, hint] = capture(executor, ["invoice unit anomaly", "legacy parser log"].map(value => ({
    kind: "test_result", nonce: randomUUID(), text: value, fields: { result: "failure" },
  })));
  const claim = perform(session, "report", { kind: "claim", fields: { subject: "loader", predicate: "source",
    value: "historical-parser", terms: ["legacy"], falsifier: "Inspect the observed parser path" },
  links: [{ ref: raw.ref }] }).receipt.ref;
  const suggest = arm => perform(session, "suggest", { terms: ["invoice"], version: "tools-v1", arm }).items[0];
  const control = suggest("control");
  const treatment = suggest("full");
  assert.equal(control.evidence[0], raw.ref);
  assert.equal(treatment.evidence[0], hint.ref);
  assert.equal(treatment.tools[0], "check_legacy");
  if (destination) {
    const ticket = join(store, "agent.json");
    writeFileSync(ticket, JSON.stringify({ root: store, uid, token }), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ cwd: realpathSync(tree), ticket, claim, run, control, treatment }));
  } else {
    perform(session, "challenge", { fields: { claim, reason: "No request reached this parser", check: "Inspect actual path" } });
    assert.deepEqual(suggest("control"), suggest("full"));
    console.log("Verified sealed input, direct observation, both optional rankings and immediate challenge fallback.");
  }
} finally {
  a.close();
  if (!destination) rmSync(base, { recursive: true, force: true });
}
