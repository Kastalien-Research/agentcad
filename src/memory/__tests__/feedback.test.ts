import { expect, it } from "vitest";
import { fixture } from "./fixture.js";
import { Reader } from "../reader.js";
import { Desk, sha, uuid } from "../base.js";
import { choose, type Experiment } from "../feedback.js";
import { moduleScores, Snapshot } from "../projection.js";
import { Archive } from "../vault.js";

const claim = {
  subject: "invoice",
  predicate: "source",
  value: "cedar",
  terms: ["cedar"],
  basis: "conjecture",
  validForMs: 10000,
  falsifier: "Read the current unit.",
};
const tool = (name: string, tags: string[] = []) => ({
  name,
  tags,
  description: name + " lookup",
  schemaDigest: sha(name),
});
function experiment() {
  const f = fixture();
  f.a.provision();
  const host = f.token("A", "host"),
    exec = f.token("A", "executor"),
    reporter = f.token("A", "reporter");
  const [birch, cedar] = f.a.append(host, "project", [
    { kind: "returned", text: "birch reference", nonce: "birch" },
    { kind: "returned", text: "cedar reference", nonce: "cedar" },
  ]);
  let clear = true;
  const config: Experiment = {
    catalog: "tools1",
    tools: [tool("birch"), tool("cedar"), tool("compare", ["recheck"])],
    treatment: "full",
    lanes: ["evidence", "tools"],
    gate: () => (clear ? "clear" : "hold"),
  };
  const api = new Reader(f.a, config);
  const input = (params = {}) => ({
    schema: "uc.memory/1" as const,
    requestId: uuid(),
    op: "suggest" as const,
    view: "project" as const,
    params: { terms: ["birch"], catalog: "tools1", ...params },
  });
  const suggest = (params = {}) => api.call(host, input(params)).items[0] as any;
  const report = (params = {}) =>
    (f.read(reporter, "report", { statement: "Check the source.", claim, ...params }).items[0] as any).ref;
  const state = () => f.read(host, "state").items as any[];
  return {
    ...f,
    host,
    exec,
    reporter,
    birch,
    cedar,
    config,
    api,
    input,
    suggest,
    report,
    state,
    hold: () => {
      clear = false;
    },
  };
}
it("caps the whole state cursor chain at the first expiring premise, including filtered-out dependencies", () => {
  const { read, report, host, tick } = experiment();
  const premise = report({ claim: { ...claim, validForMs: 1100 } });
  const derived = report({
    claim: { ...claim, type: "entity" },
    links: [{ ref: premise, relation: "based_on" }],
  });
  report({ claim: { ...claim, type: "entity" } });
  report({ claim: { ...claim, type: "entity" } });
  const page = (cursor?: string) => read(host, "state", { part: "entities", limit: 1, cursor });
  const first = page();
  expect(first.next).toBeDefined();
  tick(1099);
  const second = page(first.next);
  expect(second.items[0]).toMatchObject({ status: "working" });
  expect(second.next).toBeDefined();
  expect(page(second.next).items[0]).toMatchObject({ ref: derived, status: "working" });
  tick(1);
  expect(() => page(second.next)).toThrow("STALE_VIEW");
  const fresh = read(host, "state").items;
  expect(fresh).toContainEqual(expect.objectContaining({ ref: premise, status: "expired" }));
  expect(fresh).toContainEqual(expect.objectContaining({ ref: derived, status: "unsupported" }));
  expect(page(page().next).items[0]).toMatchObject({ status: "working" });
});

it("discards a pending projection if a claim expired between computation and release", () => {
  const { a, host, report, tick, state } = experiment();
  report({ claim: { ...claim, validForMs: 10 } });
  expect(state()[0].status).toBe("working");
  expect(() =>
    a.access(host, "project", ["host"], ["state"], (v) => {
      const pending = new Snapshot(v, true).newestClaims();
      expect(pending[0].status).toBe("working");
      tick(10);
      return pending;
    }),
  ).toThrow("STALE_VIEW");
  expect(state()[0].status).toBe("expired");
});

it("invalidates a live state page on doubt but keeps raw evidence pages frozen", () => {
  const { read, report, host, reporter, d, token } = experiment();
  const prior = report();
  report();
  const page = (cursor?: string) => read(host, "state", { limit: 1, cursor });
  const raw = (cursor?: string) => read(host, "search", { terms: ["reference"], limit: 1, cursor });
  const state = page();
  const evidence = raw();
  expect(page(state.next).items[0]).toMatchObject({ ref: prior, status: "working" });
  read(reporter, "challenge", { prior, reason: "The reference points to different metadata." });
  expect(() => page(state.next)).toThrow("STALE_VIEW");
  expect(page(page().next).items[0]).toMatchObject({ ref: prior, status: "questioned" });
  expect(raw(evidence.next).asOf).toBe(evidence.asOf);
  const fresh = page();
  expect(() => read(token("B", "reader"), "state", { limit: 1, cursor: fresh.next })).toThrow("STALE_VIEW");
  d.configure("state", false);
  expect(() => page(fresh.next)).toThrow("UNSUPPORTED");
  d.configure("state", true);
  expect(() => page(fresh.next)).toThrow("STALE_VIEW");
  const beforeRevoke = page();
  d.revoke(host);
  expect(() => page(beforeRevoke.next)).toThrow("UNAUTHENTICATED");
});

it("uses a single conjecture for both lanes, preserves explicit choices and cancels a queued step on reasoned doubt", () => {
  const { host, reporter, birch, cedar, suggest, report, config, api, input, state, read, a, hold } = experiment();
  expect(suggest().route).toBe("raw_search");
  const basis = report();
  const offered = suggest();
  expect(offered).toMatchObject({
    route: "conditioned_search",
    basis,
    raw: { evidence: [birch.ref], tools: ["birch"] },
  });
  expect(offered.items[0].ref).toBe(cedar.ref);
  expect(offered.tools[0].name).toBe("cedar");
  expect(suggest({ raw: true }).items[0].ref).toBe(birch.ref);
  expect(suggest({ explicit: birch.ref, tool: "birch" })).toMatchObject({
    route: "explicit_ref",
    tools: [{ name: "birch" }],
  });
  expect(suggest({ binding: "unknown" })).toMatchObject({ route: "unresolved", items: [] });
  config.treatment = "corroborated";
  expect(suggest().route).toBe("raw_search");
  config.treatment = "full";
  a.append(host, "project", [{ kind: "returned", text: "unrelated cat", nonce: "unrelated" }]);
  expect(suggest().basis).toBe(basis);
  const ready = suggest();
  let submitted = 0;
  api.submit(host, input(), ready.stamp, () => submitted++);
  const [challenge] = read(reporter, "challenge", { prior: basis, reason: "The expected match was missing." })
    .items as any[];
  expect(() => api.submit(host, input(), ready.stamp, () => submitted++)).toThrow("STALE_VIEW");
  expect(submitted).toBe(1);
  expect(state()[0]).toMatchObject({ status: "questioned" });
  const next = suggest();
  expect(next).toMatchObject({ counter: challenge.ref, check: "compare", route: "raw_search" });
  expect(next.items.some((e: any) => e.ref === cedar.ref)).toBe(false);
  expect(next.tools.some((e: any) => e.name === "cedar")).toBe(false);
  a.purge(challenge.ref);
  expect(state()[0].status).toBe("questioned");
  const inert = suggest();
  hold();
  expect(() => api.submit(host, input(), inert.stamp, () => submitted++)).toThrow("FENCED");
});
it("deduplicates origins, validates every necessary intermediate and never revives refuted beliefs after purge", () => {
  const { a, d, clock, exec, host, report, state, suggest, config, read } = experiment();
  const observation = (origin: string, value: string) =>
    a.append(exec, "project", [
      {
        kind: "measurement",
        nonce: uuid(),
        fact: { subject: "invoice", predicate: "source", value },
        origin,
        text: "invoice source " + value,
      },
    ])[0];
  const first = observation("shared", "cedar"),
    second = observation("shared", "cedar");
  const based = (r: { ref: string }) => ({ ref: r.ref, relation: "based_on" });
  const one = report({ links: [based(first), based(second)] });
  expect(state()[0]).toMatchObject({ status: "working", roots: 1 });
  const another = observation("other", "cedar");
  const two = report({ links: [based({ ref: one }), based(another)] });
  expect(state()[0]).toMatchObject({ status: "verified", roots: 2 });
  const trace = () =>
    read(host, "investigate", { roots: [two], test: { subject: "invoice", predicate: "source", value: "cedar" } })
      .items[0];
  expect(trace()).toMatchObject({ supporting: 2, used: { branches: 4, reads: 5 }, coverage: "selected paths only" });
  const contrary = observation("fresh", "birch");
  expect(state().map((c) => c.status)).toEqual(["refuted", "refuted"]);
  expect(trace()).toMatchObject({ supporting: 0, unresolved: [{ ref: two, reason: "refuted" }], coverage: "partial" });
  a.purge(contrary.ref);
  expect(suggest().route).toBe("raw_search");
  const other = new Desk(d.home, clock);
  try {
    const replay = new Reader(new Archive(other), config).call(host, {
      schema: "uc.memory/1",
      requestId: uuid(),
      view: "project",
      op: "state",
    });
    expect(replay.items).toEqual(state());
  } finally {
    other.close();
  }
  a.purge(one);
  expect(state()).toEqual([]);
  expect(() => a.access(host, "project", ["host"], [], (v) => v.get(two))).toThrow("UNAVAILABLE");
  expect(a.access(host, "project", ["host"], [], (v) => v.get(first.ref).kind)).toBe("measurement");
});
it("keeps explanations separate, respects expiry and ignores a private challenge", () => {
  const { a, host, reporter, report, state, suggest, read, tick } = experiment();
  a.provision("A");
  const first = report();
  const rival = report({ claim: { ...claim, value: "birch", terms: ["birch"] } });
  expect(suggest().competing).toBe(true);
  expect(suggest().route).toBe("raw_search");
  expect(suggest({ chosen: first }).basis).toBe(first);
  expect(() => read(reporter, "challenge", { prior: rival, reason: "Not authorized." }, "private")).toThrow(
    "UNAVAILABLE",
  );
  expect(state()[0].status).toBe("working");
  tick(10001);
  expect(state().every((c) => c.status === "expired")).toBe(true);
  expect(suggest().route).toBe("raw_search");
  expect(read(host, "search", { terms: ["cedar"] }).items.length).toBeGreaterThan(0);
});
it("preserves the raw six in the limited-slot control without dropping a common counterexample", () => {
  const raw = Array.from({ length: 9 }, (_, i) => String(i));
  expect(choose(raw, ["hint"], ["counter"], (x) => x, "single")).toEqual([
    "counter",
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "hint",
  ]);
  expect(choose(raw, [], [], (x) => x, "full")).toEqual(raw.slice(0, 8));
});
it("indexes only target-specific pointers in both directions, keeps corrections and observed outcomes independent", () => {
  const { a, token, read } = fixture();
  a.provision();
  const h = token("A", "host"),
    r = token("A", "reporter"),
    x = token("A", "executor");
  const pointer = { resource: "jobs", revision: "e7", property: "backoff", locator: "limit" };
  const [proposal] = a.append(h, "project", [
    {
      kind: "proposal",
      action: "act",
      nonce: "proposal",
      targets: ["src/api/a", "src/api/b", "src/c"],
      grounding: {
        status: "cited",
        sources: [
          { ...pointer, target: "src/api/a" },
          { ...pointer, target: "src/api/b" },
          { ...pointer, resource: "unmapped" },
        ],
      },
    },
  ]);
  const [outcome] = a.append(x, "project", [
    { kind: "test_result", action: "act", nonce: "test", outcome: "failed", text: "exit 1" },
  ]);
  const jobs = read(h, "sources", { resource: "jobs" }).items as any[];
  expect(jobs).toHaveLength(2);
  const api = jobs.find((row) => row.module_ref.startsWith("api@"));
  expect(api.result).toBe("failed");
  expect(read(h, "sources", { module: api.module_ref }).items).toEqual([api]);
  expect(read(h, "sources", { resource: "unmapped" }).items[0]).toMatchObject({ module_ref: null });
  expect(
    read(h, "query", {
      sql: "SELECT module_ref, revision_ref, result FROM action_sources WHERE resource_ref=? AND relation=? ORDER BY module_ref LIMIT 25",
      bindings: ["jobs", "cited"],
    }).items,
  ).toHaveLength(2);
  const measure = () =>
    a.access(h, "project", ["host"], ["topics"], (v) =>
      moduleScores(
        new Snapshot(v),
        ["kubernetes"],
        Object.fromEntries(jobs.map((x) => [x.module_ref, x === api ? 300 : 300000])),
        { "jobs@e7": ["kubernetes"] },
      ),
    );
  expect(measure).toThrow("INCOMPLETE");
  const [corrected] = read(r, "ground", {
    action: "act",
    supersedes: proposal.ref,
    grounding: { status: "cited", sources: [{ ...pointer, target: "src/api/a" }] },
  }).items as any[];
  const scores = measure();
  expect(scores.items[0].module).toBe(api.module_ref);
  expect(scores.items[0].score).toBeGreaterThan(scores.items[1].score);
  expect(() => read(r, "ground", { action: "act", grounding: { status: "unknown" } })).toThrow("KEY_REUSED");
  read(r, "ground", { action: "act", supersedes: corrected.ref, grounding: { status: "unknown" } });
  expect(read(h, "sources", { resource: "jobs" }).items).toEqual([]);
  expect(read(h, "query", { sql: "SELECT result, grounding_status FROM actions" }).items).toEqual([
    { result: "failed", grounding_status: "unknown" },
  ]);
  expect(read(h, "read", { ref: outcome.ref, encoding: "text" }).items[0]).toMatchObject({ bytes: "exit 1" });
});
