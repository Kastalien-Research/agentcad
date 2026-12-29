import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure } from "../control.js";
import type { Policy } from "../control.js";
import { reorder } from "../state.js";
import { scenario } from "./fixture.js";

const lens = { task: "trial", snapshot: "checkout", environment: "lab", toolVersion: "v1" };
const fact = { subject: "proxy", predicate: "strips", value: "yes" };
const kinds = ["measurement", "report", "claim", "challenge", "output"];
const settings: Partial<Policy> = {
  features: ["state", "capture", "text", "rank", "tools", "packet", "team", "share", "query"],
  terms: ["headers"],
  tools: [
    { name: "verify", tags: [], description: "Independent check", schema: "v1", recheck: true },
    { name: "request", tags: [], description: "Send", schema: "v1", recheck: false },
    { name: "trace", tags: ["headers"], description: "Trace", schema: "v1", recheck: false },
  ],
};
function setup(t: { onTestFinished: (fn: () => void) => unknown }) {
  const s = scenario(settings);
  t.onTestFinished(s.dispose);
  const a = s.issue(
    "investigator",
    ["observer", "read", "report", "executor", "witness", "withdraw", "team"],
    { ...lens, origin: "instrument-a", bodyKinds: kinds },
  );
  const other = s.issue("investigator", ["executor", "read"], {
    ...lens,
    origin: "instrument-b",
    bodyKinds: kinds,
  });
  const measure = (value = "yes", login = a, validMs = 50000) =>
    s.act(login, "capture", {
      kind: "measurement",
      measurement: { ...fact, value },
      body: "sample " + value,
      validMs,
    }).ref;
  const report = (refs: string[] = [], user = a, extras = {}) =>
    s.act(user, "report", {
      kind: "claim",
      body: "Missing",
      belief: { ...fact, falsifier: "Trace", terms: ["headers"] },
      links: refs.map((ref) => ({ ref })),
      ...extras,
    });
  const claims = (user = a, params = {}) => s.act(user, "state", params).items;
  const suggest = (params = {}, user = a) =>
    s.act(user, "suggest", { terms: ["request"], ...params }).items[0];
  const output = (body: string) => s.act(a, "capture", { kind: "output", body }).ref;
  return { ...s, a, other, claims, suggest, report, measure, output };
}

describe("authorized graph revision and experimental retrieval", () => {
  it("uses a single conjecture in both lanes, preserves controls and invalidates the pending request at admission", (t) => {
    const s = setup(t);
    const { a, act, suggest, report, claims } = s;
    const baseline = s.output("request retry");
    const alternate = s.output("headers upstream");
    const clue = report().ref;
    expect(claims()[0]).toMatchObject({ ref: clue, status: "working", roots: 0 });
    const result = suggest();
    expect(result.evidence[0].ref).toBe(alternate);
    expect(result.tools.map((tool: any) => tool.id)).toEqual(["verify", "trace", "request"]);
    expect(result.packet.base + result.packet.items[0].ref).toBe(clue);
    expect(Buffer.byteLength(JSON.stringify(result.packet))).toBeLessThanOrEqual(512);
    expect(suggest({ policy: "corroborated" }).evidence[0].ref).toBe(baseline);
    expect(suggest({ policy: "off" }).packet).toEqual(result.packet);
    expect(suggest({ policy: "off" }).evidence[0].ref).toBe(baseline);
    expect(suggest({ ref: baseline, tool: "request" })).toMatchObject({
      route: "explicit_ref",
      evidence: [{ ref: baseline }],
      tools: [{ id: "request" }],
    });
    expect(() => suggest({ ref: "abc" })).toThrow("UNAVAILABLE");
    const witness = (stage: string) =>
      act(a, "recordExposure", { stage, receipt: result.receipt, digest: result.digest });
    expect(() => witness("submitted")).toThrow("FENCED");
    witness("approved");
    witness("included");
    act(a, "challenge", {
      body: "Upstream saw headers",
      links: [{ ref: clue, relation: "contradicts" }],
      validMs: 40,
    });
    expect(() => witness("submitted")).toThrow("STALE_VIEW");
    expect(suggest().evidence[0].ref).toBe(baseline);
    s.tick(41);
    expect(claims()[0].status).toBe("questioned");
    expect(suggest().claim).toBeUndefined();
  });
  it("collapses correlated measurements, tests disagreement and disqualifies dependent paths after challenge expiry", (t) => {
    const { a, other, measure, claims, report, tick, suggest } = setup(t);
    const r = measure(),
      duplicate = measure(),
      independent = measure("yes", other);
    const first = report([r, duplicate]).ref;
    const next = report([first, independent]).ref;
    expect(claims().map((e: any) => [e.roots, e.status])).toEqual([
      [1, "working"],
      [2, "verified"],
    ]);
    expect(suggest().conflict).toBe(true);
    expect(suggest({ choose: next }).claim).toBe(next);
    const contrary = measure("no", other, 5);
    expect(claims()[1]).toMatchObject({ status: "questioned", contrary: [contrary] });
    measure("no", a, 10);
    expect(claims()[0].status).toBe("refuted");
    tick(11);
    expect(claims().every((c: any) => c.status === "questioned")).toBe(true);
    expect(suggest().route).toBe("raw_search");
  });
  it("prevents a private challenge from changing a common view while enabling a distinct common challenge", (t) => {
    const s = setup(t);
    const { act, claims, report } = s;
    const b = s.issue("shared", ["team", "read", "report"], {
      ...lens,
      bodyKinds: kinds,
      shareKinds: ["claim"],
    });
    const c = s.issue("other", ["team", "read", "report"], {
      ...lens,
      bodyKinds: kinds,
      shareKinds: ["challenge"],
    });
    const { ref, published } = report([], b);
    const shared = () => claims(c, { audience: "project" });
    const before = shared();
    expect(before[0].ref).toBe(published);
    act(b, "challenge", { body: "local evidence", links: [{ ref, relation: "contradicts" }] });
    expect(claims(b)[0].status).toBe("questioned");
    expect(shared()).toEqual(before);
    expect(() =>
      act(c, "challenge", { body: "hidden", links: [{ ref, relation: "contradicts" }], audience: "project" }),
    ).toThrow("UNAVAILABLE");
    act(c, "challenge", {
      body: "common contrary",
      links: [{ ref: published, relation: "contradicts" }],
      audience: "project",
    });
    expect(shared()[0].status).toBe("questioned");
  });
  it("uses exact current bindings, fails closed on missing keys and keeps wiki and stale contexts unsteered", (t) => {
    const { owner, tree, suggest, output, issue, report } = setup(t);
    const ref = output("request");
    output("headers");
    report();
    configure(owner, { ...settings, keys: { active: ref } });
    expect(suggest({ key: "active" })).toMatchObject({ route: "binding_lookup", evidence: [{ ref }] });
    expect(() => suggest({ key: "unknown" })).toThrow("UNAVAILABLE");
    const old = issue("investigator", ["read"], { ...lens, snapshot: "other" });
    expect(suggest({}, old)).toMatchObject({ route: "raw_search" });
    mkdirSync(join(tree, ".claude"));
    writeFileSync(join(tree, ".claude", "decision-wiki.json"), "{}");
    const guarded = suggest();
    expect(guarded.route).toBe("raw_search");
    expect(guarded.packet).toBeUndefined();
  });
  it("uses a bounded exact reducer with no delegation or inference from repeated origins", (t) => {
    const { a, act, other, measure, report, claims } = setup(t);
    const seeds = [report([measure(), measure(), measure("no", other)]).ref];
    const scope = claims()[0].scope_ref;
    const inspect = (budget: object) =>
      act(a, "investigate", { subject: fact.subject, predicate: fact.predicate, seeds, scope, budget })
        .items[0];
    const all = inspect({});
    expect(all.answer).toBe("disagreement");
    expect(all.cost).toMatchObject({ reads: 3, models: 0 });
    expect(all.originRefs).toHaveLength(2);
    expect(all.citations).toHaveLength(2);
    expect(inspect({ depth: 0 }).missing).toContain("depth budget");
    expect(inspect({ reads: 1 }).remaining.length).toBeGreaterThan(0);
    expect(inspect({ bytes: 1 }).answer).toBe("unresolved");
  });
  it("protects six originals, one contrary and at most one hint across 1000 deterministic orders", () => {
    for (let i = 0; i < 1000; i++) {
      const items = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ id: prefix + i }));
      const raw = items(i % 101, "r");
      const hints = items(i % 23, "h");
      const contradiction = { id: "x" };
      const one = reorder(raw, hints, contradiction, "one").map((item) => item.id);
      expect(one.length).toBeLessThanOrEqual(8);
      expect(one.slice(0, Math.min(7, 1 + raw.length))).toEqual([
        "x",
        ...raw.slice(0, 6).map((item) => item.id),
      ]);
      expect(one.filter((id) => id.startsWith("h"))).toHaveLength(hints.length ? 1 : 0);
      expect(reorder(raw, raw, undefined, "full")).toEqual(raw.slice(0, 8));
    }
  });
});
