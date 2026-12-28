import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./memory-fixture.mjs";
import { rankTopics } from "../memory/topics.mjs";
import { ordered } from "../memory/graph.mjs";

test("the sample's four different Kubernetes densities reproduce the published arithmetic", () => {
  const data = [
    ["controller", 300, 12, 12],
    ["platform", 300000, 12, 12],
    ["gateway", 300, 12, 60],
    ["shim", 3, 1, 1],
    ["a", 1200, 0, 8],
    ["b", 900, 0, 7],
    ["c", 1500, 0, 9],
    ["d", 1800, 0, 14],
  ];
  const sample = {
    mapping: "fixture",
    modules: data.map(([module, lines]) => ({ module, lines })),
    dictionary: [],
  };
  const population = [];
  for (const [module, , hits, total] of data)
    for (let i = 0; i < total; i++) {
      const resource = module + "-" + i;
      sample.dictionary.push({ resource, revision: "a", tags: i < hits ? ["kubernetes"] : [] });
      population.push({
        resource_ref: resource,
        revision_ref: "a",
        module_ref: module + "@fixture",
        row_ref: resource,
      });
    }
  const query = (normalization) => rankTopics(sample, population, { topics: ["kubernetes"], normalization });
  const output = query("standard");
  assert.equal(output.avgL, 38250.375);
  assert.equal(output.parameters[0].df, 4);
  assert.deepEqual(
    output.items.slice(0, 4).map((item) => item.score.toFixed(3)),
    ["1.487", "1.487", "1.173", "0.945"],
  );
  assert.equal(output.items[1].counts[0].share, 0.2);
  assert.equal(query("half").items[2].module, "platform@fixture");
  assert.equal(query("none").items[0].score, query("none").items[2].score);
});

test("score only a frozen population of executed grounded actions, omitting denied attempts and opens", (t) => {
  const f = fixture(t, { policy: { features: ["capture", "history", "bodies", "topicRanking"] } });
  const a = f.client();
  const target = "src/billing/rule.ts";
  const cite = (resource) => ({ resource, revision: "ed7", property: "limit", target });
  const source = cite("docs/jobs");
  a.capture("opened", { kind: "opened", opened: cite("guide") });
  const opened = a("sources", { resource: "guide" }).items;
  assert.ok(opened.length && opened.every((item) => item.relation === "opened"));
  for (const id of ["first", "second", "denied"]) {
    a.capture(id, {
      kind: "proposal",
      action: id,
      targets: [target],
      grounding: { status: "cited", sources: [id === "denied" ? cite("unsupported") : source] },
    });
    a.capture(id + "-done", {
      kind: id === "denied" ? "denied" : "test_result",
      outcome: id === "denied" ? "denied" : "fail",
      action: id,
    });
  }
  const final = a.capture("close", { kind: "session_close" });
  const mapping = a("sources", { resource: "docs/jobs" }).items[0].mapping_ref;
  const topicSample = {
    mapping,
    through: final.ref,
    inventory: "paths",
    snapshot: "snapshot",
    complete: true,
    modules: [
      { module: "api", lines: 150 },
      { module: "billing", lines: 80 },
      { module: "ui", lines: 210 },
    ],
    dictionary: [{ resource: "docs/jobs", revision: "ed7", tags: ["jobs"] }],
  };
  assert.throws(() => a("topics", { topics: ["jobs"] }), /UNAVAILABLE/);
  const reader = f.client({ topicSample, permissions: ["read"] });
  const { items } = reader("topics", { topics: ["jobs"] });
  assert.equal(items[0].module, "billing@" + mapping);
  assert.deepEqual(
    items.map((item) => item.D),
    [1, 1, 0],
  );
  assert.equal(items[0].evidence.length, 2);
  assert.equal(items[2].counts[0].share, null);
  f.client({ session: "other" }).capture("later", { text: "future" });
  assert.throws(() => reader("topics", { topics: ["jobs"] }), /STALE_VIEW/);
  assert.equal(reader("sources", { resource: "docs/jobs" }).items.length, 4);
});

test("one-slot comparison protects six ranks and changes at most one card for each inventory size", () => {
  for (let n = 0; n <= 100; n++) {
    const raw = Array.from({ length: n }, (_, id) => ({ ref: String(id) }));
    const hints = Array.from({ length: 12 }, (_, id) => ({ ref: "hint-" + id }));
    const limited = ordered(raw, hints, 8, "one");
    assert.deepEqual(limited.slice(0, Math.min(6, n)), raw.slice(0, 6));
    assert.equal(limited.filter((item) => item.ref.startsWith("hint")).length, 1);
    assert.equal(new Set(limited.map((item) => item.ref)).size, limited.length);
    assert.ok(limited.length <= 8);
    assert.deepEqual(ordered(raw, hints, 8, "raw"), raw.slice(0, 8));
    assert.deepEqual(ordered(raw, hints, 8, "full"), hints.slice(0, 8));
  }
});

test("a bounded investigation folds repeated origins, reopens reports and preserves disagreements", (t) => {
  const f = fixture(t, { policy: { features: ["history", "capture", "bodies", "investigation", "graph"] } });
  const a = f.client({ task: "trial" });
  const b = f.client({ task: "trial", originFamily: "different", producer: "other" });
  const predicate = { subject: "service", predicate: "capacity" };
  const input = { kind: "measurement", text: "exact measured limit", fact: { ...predicate, value: 3 } };
  const saved = a.capture("first", input);
  a.capture("repeated", input);
  const negative = b.capture("contrary", { ...input, fact: { ...predicate, value: 4 } });
  const report = a("report", {
    statement: "investigation hypothesis",
    claim: input.fact,
    falsifier: "measure again",
    evidence: [saved.ref, negative.ref],
  });
  const question = { ...predicate, terms: ["investigation"] };
  const outcome = a("investigate", question);
  assert.equal(outcome.answer, "conflicting observations");
  assert.deepEqual(outcome.originRefs.sort(), [saved.ref, negative.ref].sort());
  assert.equal(outcome.cost.modelCalls, 0);
  assert.equal(a("investigate", { ...predicate, terms: ["measured"] }).items.length, 2);
  assert.equal(a("investigate", { ...question, reads: 2 }).truncated, true);
  const access = { task: "trial", permissions: ["read"], bindings: [{ key: "site", ref: saved.ref }] };
  const r = f.client(access);
  assert.equal(r("suggest", { key: "site", belief: report.ref }).path, "binding_lookup");
  assert.equal(r("suggest", { key: "unknown" }).path, "unresolved");
  assert.equal(f.client({ ...access, tree: "rebuilt" })("suggest", { key: "site" }).path, "unresolved");
  assert.equal(r("suggest", { ref: saved.ref }).path, "explicit_ref");
  a("withdraw", { ref: saved.ref });
  assert.throws(() => r("suggest", { key: "site" }), /UNAVAILABLE/);
});
