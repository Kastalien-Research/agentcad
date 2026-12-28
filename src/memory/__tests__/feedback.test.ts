import { expect, it } from "vitest";
import { configure } from "../authority.js";
import { purge as retire } from "../intake.js";
import { world } from "./fixture.js";
import { bindClient } from "../client.js";
import { createCodeModeRuntime } from "../../server-factory.js";
import { rankModules } from "../projection.js";
import { transact } from "../authority.js";
import { prepareTrial, releaseTrial, witnessTrial } from "../trial.js";

const policy = {
  capture: true,
  bodies: true,
  state: true,
  packets: true,
  tools: true,
  evidence: true,
  validators: ["unit"],
  catalog: [
    { name: "inspect_normal", description: "invoice amount", tags: ["normal"], schema: "v1" },
    { name: "inspect_scale", description: "inspect cents", tags: ["cents"], schema: "v1" },
  ],
};
const scope = { scope: "tree-1", task: "importer" };
const fact = { subject: "loader", predicate: "unit", value: "cents" };
const claim = { ...fact, falsifier: "Check the scale", terms: ["cents"], validForSeconds: 600, evidence: [] };
function setup() {
  const w = world(policy);
  const a = w.grant("person", ["capture", "report", "executor", "read", "packet"], scope).file;
  const baseline = w.put(a, { text: "invoice amount" }).local;
  const hint = w.put(a, { text: "cents scale example" }).local;
  const catalog = w.items(a, "capabilities")[0].catalog;
  const suggest = (override = {}) =>
    w.items(a, "suggest", { terms: ["invoice"], catalog, strategy: "full", limit: 1, ...override })[0];
  const report = (extra = {}) =>
    w.items(a, "report", { kind: "claim", claim: { ...claim, ...extra } })[0].ref;
  const state = () => w.items(a, "state", { section: "claims" });
  return { ...w, a, baseline, hint, suggest, report, state };
}
it("lets a provisional belief change both lanes immediately but never displaces explicit addresses, tools or the raw list", () => {
  const w = setup();
  expect(w.suggest().evidence[0].ref).toEqual(w.baseline.ref);
  const ref = w.report();
  expect(w.state()[0]).toMatchObject({ ref, originCount: 0, status: "working" });
  for (const strategy of ["shadow", "raw", "corroborated"])
    expect(w.suggest({ strategy }).evidence[0].ref).toBe(w.baseline.ref);
  const next = w.suggest();
  expect(next.displacement).toEqual([w.baseline.ref]);
  expect(next.evidence[0].snippet).toContain("cents");
  expect(next.tools[0].name).toBe("inspect_scale");
  expect(next.rawTools[0].name).toBe("inspect_normal");
  expect(w.suggest({ tool: "inspect_normal" }).tools[0].name).toBe("inspect_normal");
  expect(w.suggest({ ref: w.baseline.ref }).evidence.ref).toBe(w.baseline.ref);
  expect(w.suggest({ catalog: "unknown" }).tools).toEqual([]);
  expect(w.items(w.a, "packet", { epoch: "turn", gate: "clear" })[0].claims[0].ref).toBe(ref);
  expect(() => w.items(w.a, "packet", { epoch: "turn", gate: "pending" })).toThrow("INVALID");
  w.put(w.a, { kind: "measurement", fact: { ...fact, subject: "other", value: "dollars" }, origin: "meter" });
  expect(w.suggest().claim).toBe(ref);
  w.items(w.a, "challenge", { target: ref, reason: "A failed prediction.", evidence: [] });
  expect(w.suggest().claim).toBeUndefined();
  expect(w.suggest().tools[0].name).toBe("inspect_normal");
  expect(w.suggest({ strategy: "raw" }).evidence[0].ref).toBe(w.baseline.ref);
  configure(w.admin, { evidence: false });
  expect(w.suggest().evidence[0].ref).toBe(w.baseline.ref);
  expect(w.state()[0].status).toBe("questioned");
});

it("collapses duplicate origins, invalidates intermediate claims, and keeps a durable veto after counterevidence expires", () => {
  const w = setup();
  const measure = (origin: string, value: string) =>
    w.put(w.a, { kind: "measurement", text: value, fact: { ...fact, value }, origin }).local;
  const m1 = measure("meter", "cents");
  const copy = measure("meter", "cents");
  const first = w.report({ evidence: [m1, copy] });
  expect(w.state()[0]).toMatchObject({ originCount: 1, status: "working" });
  const m2 = measure("independent", "cents");
  const verified = w.report({ evidence: [{ ref: first }, m2] });
  expect(w.state().find((c) => c.ref === verified)).toMatchObject({ originCount: 2, status: "verified" });
  const dependent = w.report({ subject: "dependent", evidence: [{ ref: verified }] });
  configure(w.admin, { retentionMs: 10 });
  const contrary = measure("direct", "decimals");
  expect(w.state().find((c) => c.ref === verified).status).toBe("refuted");
  expect(w.state().find((c) => c.ref === dependent).status).toBe("questioned");
  w.advance(100);
  expect(w.suggest().claim).toBeUndefined();
  expect(() => w.items(w.a, "read", contrary)).toThrow("UNAVAILABLE");
  expect(w.state().find((c) => c.ref === verified).status).toBe("refuted");
  retire(w.admin, "personal", first, "person");
  expect(w.state()).toEqual([]);
  expect(w.items(w.a, "read", m2)[0].fidelity).toBe("exact");
});

it("keeps competing interpretations, preserves raw results on uncertainty and isolates private contradictions", () => {
  const w = setup();
  const a = w.report();
  const b = w.report({ value: "decimals", terms: ["invoice"] });
  expect(w.suggest().reason).toEqual("unresolved");
  expect(w.suggest({ selected: a }).claim).toEqual(a);
  expect(w.suggest({ selected: b }).claim).toEqual(b);
  configure(w.admin, { projectReads: true, release: true, standing: ["observation"] });
  const shared = w.grant("person", ["share", "project", "read", "capture", "report"], scope).file;
  const params = { audience: "project", kind: "claim", claim };
  const publicClaim = w.items(shared, "report", params)[0];
  w.items(w.a, "challenge", { target: a, reason: "Missing check", evidence: [] });
  const session = w.grant("successor", ["project", "read"], scope).file;
  expect(w.items(session, "state", { section: "claims", audience: "project" })[0]).toMatchObject({
    ref: publicClaim.ref,
    status: "working",
  });
  expect(() =>
    w.items(shared, "challenge", {
      audience: "project",
      target: a,
      reason: "invalid cross-reference",
      evidence: [],
    }),
  ).toThrow("UNAVAILABLE");
  const different = w.grant("other", ["project", "read"], { ...scope, scope: "tree-2" }).file;
  expect(w.items(different, "state", { section: "claims", audience: "project" })[0].status).toBe("stale");
});

it("holds the packet fixed, distinguishes offer from observed inclusion, and rejects stale or held experiments", () => {
  const w = setup();
  configure(w.admin, { models: true });
  const target = w.report();
  const catalog = w.items(w.a, "capabilities")[0].catalog;
  const base = {
    arm: "C",
    audience: "personal",
    gate: "clear",
    epoch: "one",
    attempt: "one",
    capacity: "available",
    query: { catalog, terms: ["invoice"], limit: 1 },
  } as const;
  const a = prepareTrial(w.a, base);
  const treatment = { ...base, arm: "D" } as const;
  const b = prepareTrial(w.a, treatment);
  expect(a.packetDigest).toBe(b.packetDigest);
  expect(a.cardsDigest).not.toBe(b.cardsDigest);
  const offered = releaseTrial(w.a, base, a.ticket);
  expect(() => witnessTrial(w.a, a.ticket, offered, "submitted")).toThrow("FENCED");
  expect(() => witnessTrial(w.a, a.ticket, {}, "included")).toThrow("FENCED");
  expect(witnessTrial(w.a, a.ticket, offered, "included").stage).toBe("included");
  expect(witnessTrial(w.a, a.ticket, offered, "submitted").stage).toBe("submitted");
  w.items(w.a, "challenge", { target, reason: "Unit discrepancy", evidence: [] });
  expect(() => releaseTrial(w.a, treatment, b.ticket)).toThrow("STALE_VIEW");
  expect(() => prepareTrial(w.a, { ...base, gate: "pending" } as any)).toThrow("INVALID");
});

it("routes an explicit capability to a single Code Mode runtime, never to the global catalog", async () => {
  const w = world({ ...policy, models: true });
  const person = w.grant("agent", ["read", "report", "capture"], { ...scope, destination: "model" });
  w.put(person.file, { text: "approved evidence" });
  const memory = bindClient(person.file);
  const enabled = await createCodeModeRuntime({ memory });
  const disabled = await createCodeModeRuntime({});
  expect(disabled.searchCatalog.operations.memory).toBeUndefined();
  expect(enabled.searchCatalog.operations.memory.search.sdkMethod).toBe("tb.memory.search");
  const run = async (c: string) =>
    JSON.parse((await enabled.executeTool.handle({ code: "async()=>{" + c + "}" })).content[0].text);
  const first = await run(
    'const e=(await tb.memory.search({terms:["approved"]})).items[0];await tb.vars.set("ref",e.ref);return e.ref',
  );
  expect(first.result).toMatch(/^ucmem:\/\//);
  const second = await run(
    'return (await tb.memory.read({ref:await tb.vars.get("ref"),encoding:"text"})).items[0].content',
  );
  expect(second.result).toBe("approved evidence");
  const another = await createCodeModeRuntime({ memory });
  expect(
    JSON.parse((await another.executeTool.handle({ code: "async()=>tb.vars.list()" })).content[0].text).result
      .count,
  ).toBe(0);
  expect(
    JSON.parse(
      (
        await another.executeTool.handle({
          code: 'async()=>tb.memory.read({ref:"' + first.result + '",encoding:"text"})',
        })
      ).content[0].text,
    ).result.items[0].content,
  ).toBe("approved evidence");
  const twice = await run(
    'for (const requestId of ["a","b"]) await tb.memory.report({requestId,kind:"report",text:"lead",evidence:[]})',
  );
  expect(twice.error).toMatch(/one mutation/);
  configure(w.admin, { models: false });
  expect((await run("return tb.memory.sessions()")).error).toContain("UNAUTHORIZED");
});

it("reproduces the documented line-adjusted BM25 ordering with zero-hit modules and deduplicated source families", () => {
  const tags = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => ["jobs/" + i + "@v1", i < 12 ? ["kubernetes"] : []]),
  );
  const w = world({ allowedTags: tags });
  const modules = {
    Controller: 300,
    Platform: 300000,
    Gateway: 300,
    Shim: 3,
    Other: 1200,
    Two: 900,
    Three: 1500,
    Four: 1800,
  };
  const make = (module: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      module_ref: module + "@map1",
      resource_ref: "jobs/" + i,
      revision_ref: "v1",
      result: "passed",
    }));
  const action_sources = [
    ...make("Controller", 12),
    ...make("Platform", 12),
    ...make("Gateway", 60),
    ...make("Shim", 1),
    ...make("Shim", 1),
  ];
  const evaluate = (b: number) =>
    transact(w.admin, "owner", (ctx) =>
      rankModules(ctx, { actions: [], action_sources } as any, {
        mapping: "map1",
        modules,
        topics: ["kubernetes"],
        b,
        k: 1.2,
      }),
    );
  const ranking = evaluate(0.75);
  expect(ranking.map((x) => x.module).slice(0, 4)).toEqual(["Controller", "Gateway", "Shim", "Platform"]);
  expect(ranking[0].score).toBeCloseTo(1.487, 3);
  expect(ranking[1].stats[0].share).toBeCloseTo(0.2);
  expect(evaluate(0.5)[2].module).toBe("Platform");
});
