import { test, expect, afterEach } from "vitest";
import { fixture, policy } from "./fixture.js";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { configure, decode, revoke, sha } from "../trust.js";
import { adapter, call } from "../protocol.js";
import { createCodeModeRuntime } from "../../server-factory.js";

const fixtures: ReturnType<typeof fixture>[] = [];
function make(options = {}) {
  const f = fixture(options);
  fixtures.push(f);
  return f;
}
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
const text = (value: string) => ({ type: "text", value });
const source = { resource: "k8s/jobs", revision: "e1", locator: "limits", property: "backoff" };
const capture = (n: number) => ({
  kind: "result",
  native: "event" + n,
  turn: "t1",
  body: text("invoice failure number " + n),
});
function wiki(work: string) {
  mkdirSync(join(work, ".claude"));
  writeFileSync(
    join(work, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        invoice: { globs: ["src/**"] },
        api: { globs: ["src/api/**"] },
        web: { globs: ["ui/**"] },
      },
    })
  );
}

test("unassigned producer and child, standing grant, private differential, exact citation and withdrawal", () => {
  const f = make();
  const a = f.handle(f.bind("alice", { standing: policy.standing, task: undefined }).profile);
  const child = f.handle(
    f.bind("alice-child", { standing: policy.standing, task: undefined, session: "alice-session", child: "worker" })
      .profile
  );
  const b = f.bind("bob", { roles: ["read"], audiences: ["project"] });
  const read = f.handle(b.profile);
  a("capture", { kind: "opened", native: "start" });
  const receipts = [1, 2, 3].map((n) => a("capture", capture(n)));
  child("capture", { ...capture(4), kind: "failure" });
  const page = read("search", { terms: ["invoice"] }, "project");
  a("capture", { native: "concealed", kind: "input", body: text("invoice ".repeat(1000)) });
  const next = read("search", { terms: ["invoice"] }, "project");
  expect(next.items).toEqual(page.items);
  expect(next.view).toEqual(page.view);
  expect(next.items).toHaveLength(4);
  expect(read("sessions", {}, "project").items).toHaveLength(2);
  expect(read("turns", { session: page.items[0].session }, "project").items.length).toBeGreaterThan(0);
  const { ref, publication } = receipts[0];
  expect(ref).not.toBe(publication);
  expect(read("read", { ref: publication, encoding: "text" }, "project").items[0].value).toContain("number 1");
  expect(() => read("read", { ref }, "project")).toThrow("UNAVAILABLE");
  expect(() => read("capture", capture(7), "project")).toThrow("UNSUPPORTED");
  expect(() => read("sessions", {}, "private")).toThrow("UNAVAILABLE");
  const old = join(f.root, "backup");
  copyFileSync(join(f.home, "project.sqlite"), old);
  a("withdrawEvidence", { ref });
  expect(() => read("read", { ref: publication }, "project")).toThrow("UNAVAILABLE");
  expect(a("capture", capture(1)).withheld).toBe(true);
  copyFileSync(old, join(f.home, "project.sqlite"));
  expect(() => read("sessions", {}, "project")).toThrow("FENCED");
  revoke(f.home, b.id);
  expect(() => read("sessions", {}, "project")).toThrow("UNAUTHENTICATED");
});

test("idempotency, incompatible nonce, atomic page, explicit gaps and pre-arrival fences", () => {
  const f = make();
  const a = f.handle(f.bind("alice").profile);
  const event = { ...capture(1), position: 1 };
  const one = a("capture", event, "private", "n1");
  expect(a("capture", event, "private", "n1")).toEqual({ ...one, replayed: true, quotaWarning: undefined });
  expect(() => a("capture", capture(2), "private", "n1")).toThrow("KEY_REUSED");
  expect(() =>
    a("batch", {
      events: [
        { ...capture(2), position: 2 },
        { ...capture(3), position: 5 },
      ],
    })
  ).toThrow("RESYNC");
  expect(a("capture", { ...capture(2), position: 2 }).position).toBe(2);
  expect(a("checkReceipt", { native: "event2" })).toMatchObject({ position: 2, state: "admitted" });
  expect(a("checkReceipt", { native: "event3" })).toEqual({ state: "unknown" });
  a("denySource", { native: "event3" });
  expect(a("capture", capture(3)).withheld).toBe(true);
  expect(a("checkReceipt", { native: "event3" })).toMatchObject({ position: 3, state: "withheld" });
  a("capture", { kind: "gap", gapSize: 5, native: "missing", position: 4 });
  expect(a("capture", capture(4)).position).toBe(9);
  expect(a("reconcile").next).toBe(10);
  expect(a("search", { terms: ["invoice"] }).items).toHaveLength(3);
  expect(a("coverage").items[0].state).toBe("partial");
});

test("selection, gaps and retention preserve source positions for the writer's own turn windows", () => {
  const f = make({ retainMs: 5000 });
  const a = f.handle(f.bind("alice").profile);
  a("capture", { ...capture(1), turn: "early" });
  f.now.ms += 1000;
  a("capture", { ...capture(2), body: text("selected first") });
  a("capture", { kind: "gap", gapSize: 3, native: "missing", position: 3 });
  const last = a("capture", { ...capture(3), body: text("selected last") });
  expect(last.position).toBe(6);
  const session = a("sessions").items[0].session_ref;
  const positions = (selection?: string) =>
    a("query", { sql: "SELECT ordinal FROM events ORDER BY ordinal", selection }).items.map((x) => x.ordinal);
  const checkSelection = () => {
    const { selection } = a("select", { terms: ["selected"] });
    expect(positions(selection)).toEqual([2, 6]);
    const turns = a("turns", { session, first: 6, last: 6, selection }).items;
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ turn_ref: "t1", first_ordinal: 2, last_ordinal: 6 });
    expect(turns[0].members.map((m) => m.ordinal)).toEqual([2, 6]);
  };
  expect(positions()).toEqual([1, 2, 3, 6]);
  checkSelection();
  f.now.ms += 4000;
  expect(positions()).toEqual([2, 3, 6]);
  checkSelection();
  expect(a("coverage").items[0].state).toBe("partial");
});

test("project positions count the authorized session before selection and hide private and withdrawn events", () => {
  const f = make();
  const a = f.handle(f.bind("alice", { standing: ["result"] }).profile);
  const b = f.handle(f.bind("bob", { roles: ["read"], audiences: ["project"] }).profile);
  const first = a("capture", { ...capture(1), turn: "early" });
  a("capture", { ...capture(2), kind: "input", turn: "omitted" });
  a("capture", { kind: "gap", gapSize: 4, native: "private-gap" });
  a("capture", { ...capture(3), body: text("selected") });
  const { selection, items } = b("select", { terms: ["selected"] }, "project");
  const query = (selection?: string) =>
    b("query", { sql: "SELECT ordinal FROM events ORDER BY ordinal", selection }, "project").items.map(
      (x) => x.ordinal
    );
  expect(query()).toEqual([1, 2]);
  expect(query(selection)).toEqual([2]);
  const window = { session: items[0].session, first: 2, last: 2, selection };
  expect(b("turns", window, "project").items[0]).toMatchObject({ first_ordinal: 2, last_ordinal: 2 });
  a("withdrawEvidence", { ref: first.ref });
  expect(() => query(selection)).toThrow("STALE_VIEW");
  expect(query()).toEqual([1]);
  for (const grant of [{ roles: ["read"] }, { destination: "model" }]) {
    const restricted = f.handle(f.bind("alice", grant).profile);
    const rows = restricted("query", { sql: "SELECT ordinal FROM events ORDER BY ordinal" }).items;
    expect(rows.map((r) => r.ordinal)).toEqual([1, 2, 3]);
  }
});

test("bytes, redaction, empty and binary bodies, refused secret across chunk boundary", () => {
  const f = make();
  const a = f.handle(f.bind("alice").profile);
  const msg = "z".repeat(65535) + "Ω💡\0tail";
  const { ref } = a("capture", { native: "e1", kind: "observation", body: text(msg) });
  const first = a("read", { ref }).items[0];
  const last = a("read", { ref, lo: 65536 }).items[0];
  expect(Buffer.concat([first, last].map((x) => Buffer.from(x.value, "base64"))).toString()).toBe(msg);
  expect(first.digest).toBe(sha(msg));
  expect(() => a("read", { ref, hi: 65536, encoding: "text" })).toThrow("BYTE_BOUNDARY");
  expect(() => a("read", { ref, hi: 65537 })).toThrow("LIMIT");
  const empty = a("capture", { native: "e2", kind: "input", body: text("") });
  expect(a("read", { ref: empty.ref }).items[0].digest).toBe(sha(""));
  const bin = a("capture", { native: "e3", kind: "input", body: { type: "binary", base64: "AP8=" } });
  expect(a("read", { ref: bin.ref }).items[0].value).toBe("AP8=");
  const sensitive = "x".repeat(65532) + "SECRET-OMEGA";
  expect(() => a("capture", { native: "e4", kind: "input", body: text(sensitive) })).toThrow("WITHHELD");
  for (const file of readdirSync(f.home))
    expect(readFileSync(join(f.home, file)).includes("SECRET-OMEGA")).toBe(false);
  expect(() =>
    a("capture", {
      native: "e5",
      kind: "input",
      body: { type: "structured", value: { result: "failed", description: "x", nested: { token: "oh" } } },
    })
  ).toThrow();
  expect(() => decode('{"x":1,"\\u0078":2}')).toThrow();
});

test("verbatim turns use the admitted bytes or report what needs a separate read", () => {
  const f = make();
  const a = f.handle(f.bind("a").profile);
  const body = "x".repeat(2048) + "💡";
  a("capture", { ...capture(1), body: text(body) });
  a("capture", { ...capture(2), body: text("long".repeat(16384)) });
  a("capture", { kind: "observation", native: "third", turn: "t1" });
  const session = a("sessions").items[0].session_ref;
  const { members } = a("turns", { session, verbatim: true }).items[0];
  expect(members[0].text).toBe(body);
  expect(members[1]).toMatchObject({ total: 65536, omission: "read separately by byte range" });
  expect(members[2].omission).toBe("metadata only");
});

test("grounding stays target-specific, overlapping modules deduplicate and correction preserves the receipt", () => {
  const f = make();
  wiki(f.worktree);
  const a = f.handle(f.bind("alice").profile);
  const targets = ["src/api/a.ts", "src/api/b.ts", "ui/c.ts"];
  const grounding = {
    status: "cited",
    sources: [
      { ...source, target: targets[0] },
      { ...source, target: targets[1] },
    ],
  };
  const proposal = a("capture", { native: "e1", kind: "proposal", action: "a1", targets, grounding });
  const failed = a("capture", { native: "e2", kind: "failure", action: "a1", body: text("test failed") });
  const citations = a("sources", { resource: "k8s/jobs" }).items;
  expect(citations).toHaveLength(2);
  expect(citations.every((x) => x.result === "failure" && !x.module_ref.startsWith("web"))).toBe(true);
  expect(a("sources", { module: citations[0].module_ref }).items[0].resource_ref).toBe(source.resource);
  const result = a("query", {
    sql: "SELECT a.action_ref,a.outcome_ref,s.resource_ref FROM actions AS a JOIN action_sources AS s ON a.action_ref=s.action_ref WHERE s.relation=? ORDER BY s.module_ref LIMIT 25",
    bindings: ["cited"],
  });
  expect(result.items[0].outcome_ref).toBe(failed.ref);
  a("ground", { action: "a1", replaces: proposal.ref, grounding: { status: "unknown" } });
  expect(a("sources", { resource: "k8s/jobs" }).items).toEqual([]);
  expect(a("query", { sql: "SELECT outcome_ref,grounding_status FROM actions" }).items).toEqual([
    { outcome_ref: failed.ref, grounding_status: "unknown" },
  ]);
  a("capture", { native: "e3", kind: "proposal", action: "unreported" });
  expect(a("coverage").items.at(-1).grounding_status).toBe("unreported");
  expect(() => a("ground", { action: "a1", grounding: { status: "cited", sources: [] } })).toThrow();
});

test("bounded SQL and frozen cursor reject introspection, injection, changed filters, expiry and grant changes", () => {
  const f = make();
  const a = f.handle(f.bind("alice").profile);
  a("batch", { events: [capture(1), capture(2)] });
  const opts = { terms: ["invoice"], limit: 1 };
  const first = a("search", opts);
  a("capture", capture(3));
  expect(a("search", { ...opts, cursor: first.next }).next).toBeUndefined();
  expect(() => a("search", { ...opts, terms: ["wrong"], cursor: first.next })).toThrow("STALE_VIEW");
  const select = a("select", { terms: ["invoice"] });
  expect(
    a("query", {
      selection: select.selection,
      sql: "SELECT count(*) AS n FROM events WHERE kind=?",
      bindings: ["result"],
    }).items[0].n
  ).toBe(3);
  for (const sql of [
    "SELECT name FROM sqlite_master",
    "SELECT ref FROM events;DELETE FROM events",
    "PRAGMA schema_version",
    "SELECT randomblob(1000) FROM events",
    "WITH RECURSIVE q AS (SELECT 1) SELECT * FROM q",
    "SELECT ref FROM events LIMIT 51",
  ]) {
    expect(() => a("query", { sql })).toThrow("QUERY_REJECTED");
  }
  configure(f.home, policy);
  expect(() => a("search", { ...opts, cursor: first.next })).toThrow("STALE_VIEW");
  const newCursor = a("search", opts).next;
  f.now.ms += 61000;
  expect(() => a("search", { ...opts, cursor: newCursor })).toThrow("STALE_VIEW");
});

test("quota refusal never creates a success receipt, disabled access cannot create archives", () => {
  const f = make({ quota: 1024, features: [] });
  const a = f.handle(f.bind("alice").profile);
  expect(() => a("capture", capture(1))).toThrow("UNSUPPORTED");
  expect(readdirSync(f.home).filter((s) => s.endsWith("sqlite"))).toEqual(["authority.sqlite"]);
  configure(f.home, { ...policy, quota: 1024 });
  const r = a("capture", { ...capture(1), body: text("a".repeat(1100)) });
  expect(r).toMatchObject({ ref: null, withheld: true, quotaWarning: true });
  expect(a("search", { terms: ["a"] }).items).toEqual([]);
});

test("Code Mode has a scoped adapter only on the bound runtime and enforces mutation count", async () => {
  const f = make();
  const profile = f.bind("a", { destination: "model" }).profile;
  const a = f.handle(profile);
  a("capture", capture(1));
  const normal = await createCodeModeRuntime({});
  expect(normal.searchCatalog.operations.memory).toBeUndefined();
  const runtime = await createCodeModeRuntime({ memory: adapter(profile) });
  expect(runtime.searchCatalog.operations.memory.search.sdkMethod).toBe("tb.memory.search");
  expect(runtime.searchCatalog.operations.memory.capture).toBeUndefined();
  const exec = async (code: string) => JSON.parse((await runtime.executeTool.handle({ code })).content[0].text);
  const q = await exec(
    'async()=>{ const hit=(await tb.memory.search({terms:["invoice"]})).items[0]; await tb.vars.set("ref",hit.ref); return hit.kind }'
  );
  expect(q.result).toBe("result");
  const saved = await exec('async()=>tb.memory.read({ref:await tb.vars.get("ref"),encoding:"text"})');
  expect(saved.result.items[0].value).toContain("invoice");
  const invalid = await exec(
    'async()=>{ await tb.memory.report({requestId:"x",statement:"candidate"}); return tb.memory.report({requestId:"y",statement:"second"}) }'
  );
  expect(invalid.error).toContain("one memory mutation");
});
