import { beforeEach, afterEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Owner, type Session } from "../authority.js";
import { setCatalog } from "../beliefs.js";
import { invoke, protocol } from "../broker.js";
import { assign, linkWork } from "../contacts.js";
import { investigate, offer, witness } from "../controller.js";
import { capture, withdraw } from "../intake.js";
import { type Data, random } from "../kernel.js";
import { family } from "../registry.js";
import { createVault } from "../vault.js";
import { poll, track } from "../watch.js";

let a: Owner;
let agent: Session;
let executor: Session;
let host: Session;
let tree: string;
let now: number;
let scope: Data;
const flags = ["registry","contacts","capture","bodies","inject","state","evidence","tools"];
const select = { terms: ["invoice"], version: "catalog1", arm: "full" };
const fact = { subject: "reader", predicate: "format", value: "decimal" };
const grant = (role: string, rights: string[], more: Data) => a.session(a.issue({
  actor: "owner", host: "fixture", native: "session", tree, role, rights, expires: 300000, destination: "model", ...more,
}), tree);
const call = (s: Session, op: string, params: Data, wiki = false) =>
  invoke(s, { schema: protocol, requestId: random(), op, params }, wiki);
const claim = (refs: string[] = [], fields: Data = {}) => call(agent, "report", {
  kind: "claim", fields: { ...fact, terms: ["decimal"], falsifier: "Check actual amounts", ...fields },
  links: refs.map(ref => ({ ref })),
}).receipt.ref;
const measure = (family: string, validator = "independent-v1", value = "decimal", ttlMs = 60000) => capture(executor, [{
  kind: "measurement", nonce: random(), fields: { ...fact, value, family, validator }, ttlMs,
}])[0].ref;
const status = (ref: string) => call(agent, "state", { name: "claims", limit: 50 }).items.find((c: Data) => c.ref === ref);
const ranking = (args: Data = {}, wiki = false) => call(agent, "suggest", { ...select, ...args }, wiki).items[0];

beforeEach(() => {
  tree = realpathSync(mkdtempSync(join(tmpdir(), "uc-feedback-")));
  now = 1000;
  const store = join(tree, "private");
  Owner.initialize(store, "fixture", flags);
  a = new Owner(store, () => now);
  family(a, { family: "units", owner: "owner", suite: "unit" });
  assign(a, { problem: "work", owner: "owner", modules: ["api"], lease: 200000, prior: 0 });
  setCatalog(a, "catalog1", [
    { name: "invoice", description: "Inspect invoice", tags: [] },
    { name: "decimal", description: "Inspect decimal", tags: [] },
    { name: "verify", description: "Verify the assumption", check: true, tags: [] },
  ]);
  const publisher = grant("agent", ["publish","seal","registry"], {});
  const bytes = Buffer.from("Amounts in decimal.").toString("base64");
  call(publisher, "stageEdition", { family: "units", edition: "c3", artifact: bytes,
    detail: { suite: "unit", format: 1, media: "text/plain", behavior: "Use decimal amounts." } });
  call(publisher, "publish", { family: "units", edition: "c3", expected: 0, change: "p3", summary: "New amount format." });
  const roots = { roots: [{ family: "units" }], work: "work", snapshot: "tree1", environment: "trial" };
  const plan = call(publisher, "resolve", roots).result;
  const run = call(publisher, "seal", { ...roots, expected: plan.digest }).result.run;
  call(publisher, "adopt", { run, prior: 0 });
  createVault(a, "mine", "owner", { kinds: ["test_result","report","claim","challenge","measurement","reset"],
    bodies: ["test_result","report"], ttlMs: 120000, model: true });
  scope = { task: "work", run, audience: "mine", environment: "trial", snapshot: "tree1" };
  agent = grant("agent", ["read","report"], scope);
  executor = grant("executor", ["executor","consume"], scope);
  host = grant("host", ["witness","capture"], scope);
  expect(ranking().current).toBe(false);
  const args = { run, attempt: 1, edition: "c3" };
  const load = call(executor, "loadEdition", args).result;
  call(executor, "attestConsumption", { ...args, manifestDigest: load.manifestDigest, artifact: bytes });
});
afterEach(() => { a.close(); rmSync(tree, { recursive: true, force: true }); });

test("repeated roots never multiply and old runs do not verify the current scope", () => {
  const first = measure("same");
  const copy = measure("same");
  const report = call(agent, "report", { text: "The amount is decimal", links: [{ ref: first }] }).receipt.ref;
  const dependent = claim([report, copy]);
  expect(status(dependent)).toMatchObject({ agreeing: 1, origins: 1, status: "working" });
  const independent = claim([report, measure("other")]);
  expect(status(independent)).toMatchObject({ agreeing: 2, origins: 2, status: "verified" });
  const prior = grant("executor", ["executor"], { ...scope, snapshot: "before" });
  const [old] = capture(prior, [{ nonce: random(), kind: "measurement", fields: { ...fact, family: "third", validator: "direct-v1" } }]);
  expect(status(claim([old.ref])).status).toBe("stale");
  expect(ranking().competing).toBe(true);
  expect(ranking().path).toBe("raw_search");
  expect(ranking({ choice: dependent, corroborated: true }).path).toBe("raw_search");
  expect(ranking({ choice: independent, corroborated: true }).path).toBe("conditioned_search");
});

test("direct evidence, explicit tools, wiki presence, challenge and expiry constrain optional treatment", () => {
  const source = claim();
  const dependent = claim([source], { predicate: "dependency" });
  expect(ranking({ choice: source }).tools[0]).toBe("decimal");
  expect(ranking({ choice: source, tool: "invoice" }).tools).toEqual(["invoice"]);
  expect(ranking({ choice: source }, true).tools).toEqual(["invoice"]);
  const direct = measure("source", "direct-v1", "cents", 10);
  expect(ranking({ binding: { subject: fact.subject, predicate: fact.predicate } })).toMatchObject({
    evidence: [direct], path: "binding_lookup",
  });
  expect(status(source).status).toBe("refuted");
  expect(status(dependent).status).toBe("stale");
  now += 11;
  expect(status(source).status).toBe("refuted");
  expect(ranking({ choice: source }).tools).toEqual(["invoice"]);
  const next = claim([], { predicate: "transport" });
  const challenged = call(agent, "challenge", { fields: { claim: next, reason: "Mismatch", check: "Inspect output" } }).receipt;
  expect(ranking().counterevidence).toContain(challenged.ref);
  withdraw(a, "mine", challenged.ref);
  expect(status(next).status).toBe("questioned");
  expect(ranking().tools).toEqual(["invoice"]);
});

test("packet stages are host-only, scoped and invalidated before the next host step", () => {
  const ref = claim();
  expect(() => offer(agent, 1, select, false)).toThrow("UNAUTHENTICATED");
  expect(() => offer(host, 1, select, true)).toThrow("UNSUPPORTED");
  const { handle, digest, body } = offer(host, 1, select, false);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(512);
  const packet = { handle, digest, epoch: 1 };
  expect(() => witness(host, { ...packet, stage: "included" }, false)).toThrow("FENCED");
  expect(() => witness(host, { ...packet, stage: "approved", digest: "wrong" }, false)).toThrow("STALE_VIEW");
  witness(host, { ...packet, stage: "approved" }, false);
  call(agent, "challenge", { fields: { claim: ref, reason: "Mismatch", check: "Inspect output" } });
  expect(() => witness(host, { ...packet, stage: "included" }, false)).toThrow("STALE_VIEW");
  const fresh = offer(host, 1, select, false);
  for (const stage of ["approved","included","submitted"]) {
    expect(witness(host, { handle: fresh.handle, digest: fresh.digest, epoch: 1, stage }, false).stage).toBe(stage);
  }
  now = 210000;
  expect(ranking().current).toBe(false);
  expect(() => offer(host, 1, select, false)).toThrow("UNSUPPORTED");
});

test("controller follows bounded exact evidence and reports unresolved budgets", () => {
  const [source] = capture(executor, [{ nonce: random(), kind: "test_result", fields: { result: "failure" }, text: "Units mismatch" }]);
  const { ref } = call(agent, "report", { text: "Invoice discrepancy", links: [{ ref: source.ref }] }).receipt;
  const report = investigate(agent, { terms: ["invoice"], depth: 1 });
  expect(report.citations.map(c => c.ref)).toEqual([ref, source.ref]);
  expect(report.incomplete).toBe(false);
  expect(investigate(agent, { terms: ["invoice"], reads: 2 }).incomplete).toBe(true);
  expect(investigate(agent, { terms: ["invoice"], bytes: 1 }).citations.length).toBe(0);
});

test("source polling works without capture, records a missed update once and reports loss of access", () => {
  a.configure(["contacts"]);
  const file = join(tree, "guide");
  writeFileSync(file, "before");
  track(a, { source: "handbook", producer: "publisher", path: file });
  linkWork(a, { problem: "work", source: "handbook", basis: "opened" });
  expect(poll(a)[0].status).toBe("same_sample");
  writeFileSync(file, "after");
  const changed = poll(a)[0] as Data;
  expect(changed.targets[0]).toMatchObject({ problem: "work", owner: "owner", dependency: "possible" });
  expect(poll(a)[0].status).toBe("same_sample");
  rmSync(file);
  expect(poll(a)[0].status).toBe("unknown");
  expect(a.db.one("SELECT count(*) n FROM requests")?.n).toBe(1);
});

test("a corroborated disproof survives expiration and a repeated family alone has no veto", () => {
  const ref = claim();
  measure("a", "independent-v1", "cents", 10);
  measure("a", "independent-v1", "cents", 10);
  expect(status(ref).status).toBe("working");
  measure("b", "independent-v1", "cents", 10);
  expect(status(ref).status).toBe("refuted");
  now += 11;
  expect(status(ref).status).toBe("refuted");
  expect(ranking().path).toBe("raw_search");
});
