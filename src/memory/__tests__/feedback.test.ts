import { expect, test, afterEach } from "vitest";
import { fixture } from "./fixture.js";
import { order } from "../feedback.js";
import { rankModules } from "../projection.js";

const fixtures: ReturnType<typeof fixture>[] = [];
const setup = () => {
  const f = fixture();
  fixtures.push(f);
  return { f, invoke: f.handle(f.bind("alice").profile) };
};
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
const story = (value: string) => ({ type: "text", value });
const fact = { subject: "loader", predicate: "route", value: "proxy" };
const claim = (refs: string[] = []) => ({
  statement: "Check proxy",
  claim: {
    ...fact,
    falsifier: "Look at upstream trace.",
    terms: ["proxy"],
    validForSeconds: 3600,
    evidence: refs.map((ref) => ({ ref })),
  },
});
const suggest = { terms: ["invoice"], catalog: "v1", strength: "full" };
test("one provisional belief steers both lanes immediately, preserves exact tools and stops on doubt", () => {
  const { invoke: a } = setup();
  const hit = a("capture", { native: "x", kind: "failure", body: story("invoice unit check") });
  const target = a("capture", { native: "y", kind: "observation", body: story("proxy refused call") });
  const prior = a("report", claim([hit.ref]));
  const result = a("suggest", suggest).items[0];
  expect(result.path).toBe("conditioned_search");
  expect(result.tools[0]).toBe("traceProxy");
  expect(result.rawTools[0]).toBe("testAmount");
  expect(result.evidence.map((e) => e.ref)).toContain(target.ref);
  expect(result.rawEvidence).toEqual([hit.ref]);
  expect(a("suggest", { ...suggest, strength: "off" }).items[0].tools[0]).toBe("testAmount");
  expect(a("suggest", { ...suggest, proof: "verified" }).items[0].tools[0]).toBe("testAmount");
  expect(a("suggest", { ...suggest, tool: "testAmount" }).items[0].tools).toEqual(["testAmount"]);
  expect(a("suggest", { ...suggest, exact: hit.ref }).items[0].evidence.map((e) => e.ref)).toEqual([hit.ref]);
  expect(() => a("suggest", { ...suggest, tool: "traceProxyFake" })).toThrow("UNAVAILABLE");
  const packet = a("packet", { contextEpoch: 0 }).items[0];
  expect(packet.body).toContain("working");
  const independent = a("capture", {
    native: "z",
    kind: "measurement",
    measure: { ...fact, subject: "unrelated", value: "absent", origin: "r0", procedure: "trace" },
  });
  expect(a("state").items[0].status).toBe("working");
  a("challenge", { claim: prior.ref, reason: "Prediction failed.", citations: [independent.ref] });
  expect(a("state").items[0].status).toBe("questioned");
  expect(a("suggest", suggest).items[0].tools).toEqual(["testAmount"]);
  expect(a("packet", { contextEpoch: 0 }).items[0].packetId).not.toBe(packet.packetId);
});

test("copies collapse, unknown provenance cannot verify, incompatible scope is stale and deletion cannot revive doubt", () => {
  const { f, invoke: a } = setup();
  const measured = (id: string, origin: string, value = "proxy") =>
    a("capture", { kind: "measurement", native: id, measure: { ...fact, value, origin, procedure: "trace" } });
  const one = measured("one", "family1");
  const echo = measured("echo", "family1");
  const two = measured("two", "family2");
  const weak = a("report", claim([one.ref, echo.ref]));
  const verified = a("report", claim([weak.ref, two.ref]));
  const views = a("state").items;
  expect(views[0].status).toBe("working");
  expect(views[1].status).toBe("verified");
  expect(views[1].origins).toHaveLength(2);
  const stale = f.handle(f.bind("alice", { tree: "newTree" }).profile);
  expect(stale("state").items[1].status).toBe("stale");
  const counter = measured("counter", "family3", "direct");
  expect(a("state").items.every((c) => ["stale", "refuted"].includes(c.status))).toBe(true);
  expect(JSON.parse(stale("packet", { contextEpoch: 0 }).items[0].body).claims).toEqual([]);
  a("withdrawEvidence", { ref: counter.ref });
  expect(a("state").items.every((c) => ["stale", "refuted"].includes(c.status))).toBe(true);
  a("withdrawEvidence", { ref: weak.ref });
  expect(a("state").items.some((c) => c.ref === verified.ref)).toBe(false);
});

test("a conflict blocks steering through reports and other evidence even when two roots agree", () => {
  const { invoke: a } = setup();
  const scale = (value: string) =>
    a("report", {
      statement: "Check units",
      claim: { ...claim().claim, subject: "amount", predicate: "scale", value },
    }).ref;
  const roots = ["one", "two"].map(
    (origin) =>
      a("capture", { kind: "measurement", native: origin, measure: { ...fact, origin, procedure: "trace" } }).ref
  );
  const parent = scale("minor");
  const report = a("report", { statement: "Report based on scale", links: [parent] }).ref;
  const derived = a("capture", {
    kind: "observation",
    native: "derived",
    links: [{ relation: "derived_from", ref: report }],
  }).ref;
  const children = [parent, report, derived].map((ref) => a("report", claim([ref, ...roots])).ref);
  const control = a("report", claim(roots)).ref;
  const guide = (ref: string) => a("suggest", { ...suggest, proof: "verified", claim: ref }).items[0];
  for (const ref of children) expect(guide(ref).tools[0]).toBe("traceProxy");
  const opposing = scale("major");
  const claims = a("state").items;
  for (const ref of [parent, opposing, ...children])
    expect(claims.find((c) => c.ref === ref).status).toBe("conflict");
  for (const ref of children) {
    expect(guide(ref)).toMatchObject({ path: "raw_search", tools: ["testAmount"], applied: false });
  }
  expect(a("state", { kind: "constraints" }).items.map((c) => c.ref)).toEqual([control]);
  expect(guide(control).tools[0]).toBe("traceProxy");
  const later = a("report", claim([derived, ...roots])).ref;
  expect(guide(later).tools).toEqual(["testAmount"]);
});

test("filtering, expiry and withdrawal cannot revive a conflicted path", () => {
  const { f, invoke: a } = setup();
  const parent = a("report", claim()).ref;
  const report = a("report", { statement: "Use that route", links: [parent] }).ref;
  const child = a("report", claim([report])).ref;
  f.now.ms += 1000;
  const before = f.now.ms;
  const opposite = a("report", {
    statement: "Check direct",
    claim: { ...claim().claim, value: "direct", validForSeconds: 1 },
  }).ref;
  // No state read before the filter. A narrow projection cannot clear disagreement.
  const { selection } = a("select", { before });
  const selected = a("query", { selection, sql: "SELECT status FROM claims" }).items;
  expect(selected.map((x) => x.status)).toEqual(["conflict", "conflict"]);
  f.now.ms += 1000;
  const guide = (ref: string) => a("suggest", { ...suggest, claim: ref }).items[0].tools[0];
  expect(guide(child)).toBe("testAmount");
  a("withdrawEvidence", { ref: opposite });
  expect(guide(child)).toBe("testAmount");
  const fresh = a("report", claim()).ref;
  expect(guide(fresh)).toBe("traceProxy");
  const stale = a("report", {
    statement: "Try a disqualified source",
    claim: { ...claim([report]).claim, value: "direct" },
  }).ref;
  expect(guide(stale)).toBe("testAmount");
  expect(guide(fresh)).toBe("traceProxy");
});

test("position controls protect six raw candidates and direct every optional position only when enabled", () => {
  const raw = Array.from({ length: 16 }, (_, i) => "r" + i);
  const hint = Array.from({ length: 16 }, (_, i) => "h" + i);
  expect(order(raw, hint, "counter", "off")).toEqual(["counter", ...raw.slice(0, 7)]);
  expect(order(raw, hint, "counter", "one")).toEqual([...raw.slice(0, 6), "counter", "h0"]);
  expect(order(raw, hint, "counter", "full")).toEqual(["counter", ...hint.slice(0, 7)]);
  expect(order([], hint, undefined, "one")).toEqual(["h0"]);
  expect(order(raw, [], undefined, "full")).toEqual(raw.slice(0, 8));
});

test("a bounded investigation reopens only selected evidence, folds duplicate witnesses and reports disagreement", () => {
  const { invoke: a } = setup();
  const measured = (native: string, origin: string, value = "proxy") =>
    a("capture", {
      native,
      kind: "measurement",
      measure: { ...fact, value, origin, procedure: "trace" },
      body: story(value),
    }).ref;
  const refs = [measured("one", "first"), measured("copy", "first"), measured("second", "second", "direct")];
  const report = a("report", claim(refs));
  const rerun = a("report", { statement: "Repeat the earlier report.", links: [report.ref] });
  const selection = a("select").selection;
  const question = { selection, roots: [rerun.ref], subject: fact.subject, predicate: fact.predicate };
  const result = a("investigate", question).items[0];
  expect(result.groups).toHaveLength(2);
  expect(result.conflicts).toHaveLength(1);
  expect(result.citations.map((c) => c.ref)).toEqual(refs);
  expect(result.cost).toEqual({ reads: 5, children: 0, modelCalls: 0, exactBytes: 16 });
  expect(result.universalConclusion).toBe(false);
  expect(a("investigate", { ...question, depth: 1 }).items[0].missing).toContain("depth");
  const narrow = a("select", { kinds: ["report"] }).selection;
  expect(a("investigate", { ...question, selection: narrow }).items[0].missing).toContain("outside selection");
  expect(() => a("investigate", { ...question, selection: narrow, roots: refs })).toThrow("UNAVAILABLE");
  a("withdrawEvidence", { ref: refs[0] });
  expect(() => a("investigate", question)).toThrow("STALE_VIEW");
});

test("BM25 reproduces the Kubernetes comparison, keeps zero-use modules, refuses unknown coverage", () => {
  const modules = ["controller", "platform", "gateway", "shim", "a", "b", "c", "d"];
  const sizes = Object.fromEntries(
    modules.map((name, i) => [name, [300, 300000, 300, 3, 1200, 900, 1500, 1800][i]])
  );
  const links = modules.flatMap((name, i) =>
    Array.from({ length: [12, 12, 60, 1, 8, 7, 9, 14][i] }, (_, j) => ({
      module_ref: name,
      resource_ref: name + j,
      revision_ref: "v1",
      relation: "curated",
      row_ref: name + j,
    }))
  );
  const dictionary = Object.fromEntries(
    links.map((l) => [
      l.resource_ref + "@v1",
      modules.indexOf(l.module_ref) < 4 && Number(l.resource_ref.slice(l.module_ref.length)) < 12 ? ["k8s"] : [],
    ])
  );
  const tables = { module_links: links, actions: [], coverage: [] };
  const rows = rankModules(tables, { topics: ["k8s"], basis: "curated", sizes, dictionary });
  expect(rows).toHaveLength(8);
  expect(rows.find((x) => x.module === "controller")?.score).toBeCloseTo(1.487, 3);
  expect(rows.find((x) => x.module === "platform")?.score).toBeCloseTo(0.945, 3);
  expect(rows.find((x) => x.module === "gateway")?.scores[0].share).toBe(0.2);
  expect(rows.find((x) => x.module === "shim")?.score).toBeCloseTo(1.173, 3);
  expect(() =>
    rankModules({ ...tables, coverage: [{ state: "open" }] }, { topics: ["k8s"], sizes, dictionary })
  ).toThrow("INCOMPLETE");
});
