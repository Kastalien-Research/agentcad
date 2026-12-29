import { afterEach, expect, test } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.js";
import { sha } from "../trust.js";
import { dispatch } from "../server.js";

const fixtures: ReturnType<typeof fixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
const delta = { summary: "Currency unit changes", check: "Compare invoice amount", properties: ["unit"] };
function setup(watch = false) {
  const f = fixture({ features: ["coordination"] });
  fixtures.push(f);
  const a = f.handle(f.bind("producer", { roles: ["publish", "assign", "coordinate"] }).profile);
  const bp = f.bind("consumer", { destination: "model", roles: ["coordinate", "run", "executor"] }).profile;
  const b = f.handle(bp);
  const c = f.handle(f.bind("successor", { roles: ["coordinate", "run"] }).profile);
  const verifier = f.handle(f.bind("verifier", { roles: ["verify", "accept"] }).profile);
  a("reviewFamily", {
    family: "currency",
    owner: "producer",
    suite: "units",
    watch: watch ? "pricing.json" : undefined,
  });
  a("reviewFamily", { family: "invoices", owner: "producer", suite: "sum" });
  a("reviewAssign", { task: "invoice", owner: "consumer", modules: ["invoice"], expected: 0 });
  function stage(family: string, edition: string, bytes: string, depends: string[] = []) {
    return a("reviewStageEdition", { family, edition, bytes, depends });
  }
  function pub(family: string, edition: string, expected: number, extra = {}) {
    return a("reviewPublish", { family, edition, expected, delta: { ...delta, ...extra } });
  }
  stage("currency", "c2", "cents");
  pub("currency", "c2", 0);
  stage("invoices", "i4", "old", ["c2"]);
  pub("invoices", "i4", 0);
  stage("currency", "c3", "decimal");
  const publish = (extra = {}) => pub("currency", "c3", 1, extra);
  return { f, a, b, c, verifier, bp, stage, pub, publish };
}
test("possible dependency, independent publication, timely reminders, seen stops only that request", () => {
  const { a, b, c, f, publish } = setup();
  b("reviewDepend", { task: "invoice", family: "currency", basis: "opened", property: "other" });
  const result = publish();
  expect(result.affected[0].certainty).toBe("possible");
  const { request, exchange } = result.affected[0];
  expect(a("reviewChannel", { exchange }).posts[0].author).toBe("@workspace");
  expect(b("reviewPoll").waiting[0]).toMatchObject({ author: "@workspace", replyTo: "producer" });
  expect(b("reviewPoll").waiting[0].ping.slot).toBe(0);
  f.now.ms += 30000;
  expect(b("reviewPoll").waiting[0].ping.slot).toBe(1);
  f.now.ms += 30000;
  expect(b("reviewPoll").waiting[0].ping.slot).toBe(2);
  const opening = a("reviewOpen", { exchange, message: "Please inspect.", followUp: true });
  expect(opening.request).toBe(request);
  const second = a("reviewOpen", { exchange, message: "What about tax?" }).request;
  f.now.ms += 5000;
  expect(() => c("reviewReply", { request, message: "seen" })).toThrow("UNAVAILABLE");
  b("reviewReply", { request, message: "seen" });
  f.now.ms += 25000;
  const pending = b("reviewPoll").waiting;
  expect(pending.map((x) => x.request)).toEqual([second]);
  const observed = a("reviewChannel", { exchange });
  expect(observed.producerDelayMs).toBe(60000);
  expect(observed.actionVerified).toBe(false);
  expect(observed.posts.map((p) => p.kind)).toEqual(["notice", "follow-up", "question", "seen"]);
  expect(observed.exchange.review).toBeNull();
  f.now.ms += 120000;
  expect(b("reviewPoll").waiting[0]).toMatchObject({ expired: true, ping: null });
  b("reviewReply", { request: second, message: "Only names.", disposition: "not_applicable" });
  expect(b("reviewPoll").waiting).toEqual([]);
  const fresh = a("reviewOpen", { exchange, message: "Please check the new batch too.", followUp: true });
  expect(fresh.request).not.toBe(request);
  expect(b("reviewPoll").waiting[0]).toMatchObject({ request: fresh.request, author: "producer" });
});

test("failed delivery remains recoverable, acknowledgment plus counterquestion enables return path", async () => {
  const { a, b, bp, publish } = setup();
  b("reviewDepend", { task: "invoice", family: "currency", edition: "c2", basis: "retained", property: "unit" });
  const { exchange, request } = publish({ opening: "Can you switch?" }).affected[0];
  await expect(
    dispatch(bp, async () => {
      throw new Error("offline");
    })
  ).rejects.toThrow("offline");
  let count = 0;
  await dispatch(bp, async () => {
    count++;
  });
  await dispatch(bp, async () => {
    count++;
  });
  expect(count).toBe(1);
  expect(b("reviewPoll").waiting[0].request).toBe(request);
  const result = b("reviewReply", { request, message: "No.", disposition: "dispute", question: "Can we wait?" });
  expect(a("reviewPoll").waiting[0].request).toBe(result.question);
  a("reviewReply", { request: result.question, message: "Yes.", disposition: "agree" });
  expect(b("reviewChannel", { exchange }).posts.at(-1).body).toBe("Yes.");
  expect(a("reviewPoll").waiting).toEqual([]);
});

test("reassignment fences stale responses and polling independently observes unreported file changes", () => {
  const { a, b, c, f, publish } = setup(true);
  b("reviewDepend", { task: "invoice", family: "currency", edition: "c2", basis: "retained", property: "unit" });
  const { request } = publish().affected[0];
  a("reviewAssign", { task: "invoice", owner: "successor", modules: ["invoice"], expected: 1 });
  expect(() => b("reviewReply", { request, message: "ok" })).toThrow("UNAVAILABLE");
  const outstanding = c("reviewPoll").waiting[0];
  expect(outstanding.request).not.toBe(request);
  writeFileSync(join(f.worktree, "pricing.json"), "draft");
  const check = () => c("reviewCheckReferences", { task: "invoice", family: "currency" });
  const first = check();
  expect(first.changes.at(-1).source).toBe("poll");
  expect(first.checked).toBeGreaterThan(first.reviewed);
  expect(check().checked).toBe(first.checked);
  expect(c("reviewPoll").waiting).toHaveLength(2);
  expect(a("reviewPoll").outreach).toHaveLength(2);
});

test("pin closure, stale CAS, independent consumption and conditional acceptance with a successor", () => {
  const { a, b, verifier: v, stage, pub, publish } = setup();
  const seal = { task: "invoice", roots: [{ family: "invoices", expected: 1 }] };
  const plan = b("reviewSeal", seal, "private", "seal-one");
  expect(b("reviewSeal", seal, "private", "seal-one")).toEqual(plan);
  expect(() => b("reviewSeal", { ...seal, parent: "other" }, "private", "seal-one")).toThrow("KEY_REUSED");
  const { run, pins } = plan.manifest;
  const observed = Object.fromEntries(pins.map((p) => [p.edition, p.digest]));
  const base = { run, digest: plan.digest, attempt: 1 };
  expect(() => b("reviewAttestConsumption", { ...base, observed: { c2: "bad" } })).toThrow("MIXED_PINS");
  b("reviewAttestConsumption", { ...base, observed });
  const output = { ...base, output: "12.50", target: "current" };
  const prove = () =>
    v("reviewVerifyOutput", {
      ...output,
      suites: ["units", "sum"],
      checked: observed,
      testsPassed: true,
      governanceReceipt: "gate1",
      impactsClearReceipt: "confirmed",
      targetReceipt: "legacy",
    });
  const proof = prove();
  expect(v("reviewCommitAcceptance", { ...output, proof: proof.proof }).contractEvidence.outputDigest).toBe(
    sha(output.output)
  );
  const old = prove();
  const latest = publish();
  expect(() => publish()).toThrow("HEAD_MOVED");
  expect(() => v("reviewCommitAcceptance", { ...output, proof: old.proof })).toThrow("REVIEW_REQUIRED");
  const review = latest.affected[0];
  b("reviewReply", { request: review.request, message: "Pinned old consumer.", disposition: "not_applicable" });
  expect(() => v("reviewCommitAcceptance", { ...output, proof: old.proof })).toThrow("FENCED");
  expect(() =>
    b("reviewResolve", { task: "invoice", roots: [...seal.roots, { family: "currency", expected: 2 }] })
  ).toThrow("MIXED_PINS");
  expect(() => b("reviewResolve", { task: "invoice", roots: [{ family: "currency", expected: 1 }] })).toThrow(
    "HEAD_MOVED"
  );
  expect(b("reviewInspect", { run }).manifest).toEqual(plan.manifest);
  const current = prove();
  stage("invoices", "i5", "new", ["c3"]);
  pub("invoices", "i5", 1);
  const successor = b("reviewSeal", { task: "invoice", parent: run, roots: [{ family: "invoices", expected: 2 }] });
  expect(b("reviewInspect", { run }).active.run).toBe(run);
  b("reviewAdopt", { run: successor.manifest.run, expected: 1 });
  expect(() => b("reviewAdopt", { run: successor.manifest.run, expected: 1 })).toThrow("FENCED");
  expect(() => v("reviewCommitAcceptance", { ...output, proof: current.proof })).toThrow("FENCED");
  a("reviewWithdraw", { edition: "c3", reason: "Unsafe." });
  expect(() => b("reviewResolve", { task: "invoice", roots: [{ family: "invoices", expected: 2 }] })).toThrow(
    "WITHDRAWN"
  );
});
