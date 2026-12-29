import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../core.js";
import { scoreModules, type Link } from "../projection.js";
import { fixture, type Actor, type Fixture } from "./fixture.js";

let f: Fixture;
let owner: Actor, actor: Actor;
let catalog: string;
let raw: any, hint: any, initial: any;
const claim = { subject: "importer", predicate: "unit", value: "decimal",
  falsifier: "compare units", terms: ["amount"], evidence: [], conjecture: true };
const classes = ["measurement", "test_result", "report", "ground", "challenge", "proposal", "result", "associate"];
const tools = ["test_invoice", "test_amount", "probe"].map(name => ({
  name, tags: [], schema: hash(name), description: name, recheck: name === "probe",
}));
function measure(value: string, origin: string, independentFamily = origin) {
  return actor.capture({ kind: "measurement", measurement: {
    subject: "importer", predicate: "unit", value, origin, independentFamily, procedure: "test" } });
}
function suggest(extra = {}): any {
  return actor.one("suggest", { terms: ["invoice"], mode: "full", catalog, ...extra });
}
beforeEach(() => {
  f = fixture();
  owner = f.bind("A", ["assign", "publish"]);
  owner.one("assign", { work: "invoices", generation: 0, channel: "billing", owner: "B", modules: ["billing"] });
  const pin = owner.one("stageEdition", { family: "amount", edition: "v1", property: "amount", body: "units",
    digest: hash("units"), depends: [], suite: "v1" });
  owner.one("publish", { ...{ family: "amount", edition: "v1" }, expected: 0, summary: "units" });
  const b = f.bind("B", ["seal", "attest"]);
  const run = b.one("seal", { work: "invoices", roots: [{ family: "amount", expected: 1 }], tree: hash("tree"), environment: "test" });
  b.one("attestConsumption", { run: run.id, manifest: run.digest, generation: 1, pin, observed: pin.digest, property: "amount" });
  actor = f.bind("B", ["read", "erase", "body", "report", "state", "capture", "tools", "packet", "rank", "sql", "curate"], {
    classes, run: run.id, task: "invoices", snapshot: hash("tree"), environment: "test", toolVersion: "v1", catalog: tools,
  });
  catalog = String(actor.one("capabilities").catalog);
  raw = actor.capture({ kind: "test_result", text: "invoice", result: "failure" });
  hint = actor.capture({ kind: "test_result", text: "amount", source: "amount", result: "success" });
  initial = actor.one("report", { statement: "try a different unit", claim });
});
afterEach(() => f.clean());

it("can promote a single conjecture into both discretionary lanes and never replaces explicit choices", () => {
  expect(actor.one("state")).toMatchObject({ status: "working", roots: 0 });
  const a = suggest();
  expect(a.evidence.display[0]).toBe(hint.ref);
  expect(a.evidence.raw[0]).toBe(raw.ref);
  expect(a.tools.display).toEqual(["probe", "test_amount", "test_invoice"]);
  expect(a.reason).toBe(initial.ref);
  expect(suggest({ mode: "raw" }).evidence.display).toEqual([raw.ref]);
  expect(suggest({ mode: "corroborated" }).evidence.display).toEqual([raw.ref]);
  expect(suggest({ ref: raw.ref })).toMatchObject({ path: "explicit_ref", evidence: [raw.ref] });
  expect(suggest({ tool: "test_invoice" }).tools.display).toEqual(["test_invoice"]);
  expect(suggest({ family: "amount" })).toMatchObject({ path: "binding_lookup", evidence: [hint.ref] });
  expect(() => suggest({ tool: "test_am0unt" })).toThrow("UNAVAILABLE");
  expect(suggest({ catalog: hash("changed") }).tools.display).toHaveLength(0);
  expect(actor.one("packet")).toMatchObject({ delivery: "built", untrusted: true });
  owner.one("withdrawEdition", { family: "amount", edition: "v1", expected: 1, summary: "correction" });
  expect(suggest().path).toBe("raw_search");
  expect(() => actor.one("packet")).toThrow("INCOMPLETE");
  expect(actor.one("read", { ref: raw.ref, encoding: "text" }).body).toBe("invoice");
});

it("interrupts the very next choice, propagates doubt, blocks stale packet reuse and retains vetoes after purge", () => {
  const dependent = actor.one("report", { statement: "dependent", claim: {
    ...claim, subject: "aux", evidence: [{ ref: initial.ref }] } });
  const old = actor.call("state") as any;
  const counter = actor.one("challenge", { claim: initial.ref, reason: "a known sample differs" });
  expect(suggest().reason).toBeUndefined();
  expect(suggest().evidence.display[0]).toBe(counter.ref);
  expect(() => actor.broker.call({ schema: "uc.memory/1", requestId: "repeat", op: "packet", view: old.view })).toThrow("STALE_VIEW");
  expect(actor.call("state").items).toEqual(expect.arrayContaining([
    expect.objectContaining({ ref: dependent.ref, status: "questioned" }),
  ]));
  actor.call("withdraw", { ref: counter.ref });
  expect(suggest().reason).toBeUndefined();
  expect(actor.one("state").status).toBe("questioned");
  actor.call("withdraw", { ref: initial.ref });
  expect(actor.call("state").items).toHaveLength(0);
  expect(() => actor.one("read", { ref: dependent.ref })).toThrow("UNAVAILABLE");
});

it("counts common origins once, ignores reports as proofs, and handles disproof before or after a claim", () => {
  measure("decimal", "cached");
  measure("decimal", "cached", "copy");
  expect(actor.one("state")).toMatchObject({ roots: 1, status: "working" });
  measure("decimal", "fresh");
  expect(actor.one("state")).toMatchObject({ roots: 2, status: "verified" });
  const contrary = measure("cents", "separate");
  expect(actor.one("state").status).toBe("conflict");
  actor.one("report", { statement: "old idea repeated", claim });
  actor.call("withdraw", { ref: contrary.ref });
  expect(actor.call("state").items.map((c: any) => c.status)).toEqual(["questioned", "questioned"]);
  expect(suggest().reason).toBeUndefined();
});

it("keeps both source directions through overlapping mappings, retries and a correction without reinterpreting an old path", () => {
  mkdirSync(join(f.cwd, ".claude"));
  const wiki = join(f.cwd, ".claude/decision-wiki.json");
  writeFileSync(wiki, JSON.stringify({ version: 1, modules: {
    main: { globs: ["src/**"] }, core: { globs: ["src/api/**"] }, other: { globs: ["ui/**"] },
  } }));
  const source = { resource: "k8s/jobs", revision: "doc7", property: "backoffLimit" };
  const g = { status: "cited", sources: ["src/api/test.js", "src/api/job.js"].map(target => ({ ...source, target })) };
  const proposal = actor.capture({ kind: "proposal", action: "a", call: "one",
    targets: ["src/api/test.js", "src/api/job.js", "ui/test.js"], grounding: g });
  actor.capture({ kind: "result", action: "a", call: "one", result: "failure" });
  expect(actor.call("sources", { resource: source.resource }).items).toHaveLength(2);
  expect(actor.one("sources", { module: "main" })).toMatchObject({ result: "failure", action_ref: "a" });
  expect(actor.call("sources", { module: "other" }).items).toHaveLength(0);
  writeFileSync(wiki, JSON.stringify({ version: 1, modules: { renamed: { globs: ["src/**"] } } }));
  const edited = actor.one("ground", { proposal: proposal.ref, supersedes: proposal.ref,
    grounding: { status: "cited", sources: [{ ...source, resource: "jobs", target: "src/api/job.js" }] } });
  expect(actor.call("sources", { resource: source.resource }).items).toHaveLength(0);
  expect(actor.one("sources", { module: "main" })).toMatchObject({ result: "failure", declaration_ref: edited.ref });
  expect(actor.call("sources", { module: "renamed" }).items).toHaveLength(0);
  expect(suggest().reason).toBeUndefined();
  expect(() => actor.one("packet")).toThrow("UNSUPPORTED");
  const unbound = actor.capture({ kind: "proposal", action: "b", targets: ["src/api/job.js", "ui/test.js"] });
  actor.one("ground", { proposal: unbound.ref, grounding: { status: "cited", sources: [source] } });
  expect(actor.one("sources", { resource: source.resource })).toMatchObject({ module_ref: null });
  expect(() => actor.one("ground", { proposal: unbound.ref, grounding: { status: "unknown" } })).toThrow("FENCED");
});

it("replicates the frozen module calculation with saturation, all modules and duplicate-family controls", () => {
  const sizes = { controller: 300, platform: 300000, gateway: 300, shim: 3, a: 1200, b: 900, c: 1500, d: 1800 };
  const tags: Record<string, string[]> = {};
  const links: Link[] = [];
  for (const [module, n] of Object.entries({ controller: 12, platform: 12, gateway: 60, shim: 1 })) {
    for (let i = 0; i < n; i++) {
      tags["r" + i + "@v1"] = i < 12 ? ["k8s"] : [];
      links.push({ module_ref: module, resource_ref: "r" + i, revision_ref: "v1", relation: "cited",
        result: "failure", influenced: false } as Link);
    }
  }
  const scored = scoreModules([...links, links[0]], sizes, tags, ["k8s"], "cited", true);
  expect(scored.slice(0, 4).map(m => m.score.toFixed(3))).toEqual(["1.487", "1.487", "1.173", "0.945"]);
  expect(scored[1].counts[0].share).toBe(0.2);
  expect(() => scoreModules(links, sizes, tags, ["k8s"], "cited", false)).toThrow("INCOMPLETE");
});
