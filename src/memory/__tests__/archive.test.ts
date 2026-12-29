import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { initAuthority, issue, openAuthority, revoke } from "../authority.js";
import { execute } from "../broker.js";
import { decode, hash, schema } from "../kernel.js";
import { importPage } from "../hub.js";
import { lane } from "../feedback.js";

vi.mock("node:child_process", async (importOriginal) => {
  const child = await importOriginal<typeof import("node:child_process")>();
  return { ...child, spawnSync: vi.fn(child.spawnSync) };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const kinds = [
  "proposal",
  "result",
  "observation",
  "document_open",
  "session_start",
  "close",
  "ground",
  "claim",
  "measurement",
  "challenge",
  "reset",
  "gap",
  "permission_denied",
  "dispatch",
];
const common = {
  actor: "one",
  host: "cooperator",
  nativeSession: "worker",
  sourceEpoch: "pilot1",
  snapshot: "first",
  environment: "test",
  validator: "strict",
  toolVersion: "v1",
  task: "billing",
  destination: "operator",
  roles: ["read", "observe", "execute", "report", "release", "manage", "deliver", "curate"],
  audiences: ["owner", "project"],
  formats: ["text", "metadata", "binary"],
  origin: "suite1",
  shareKinds: kinds,
};
function setup(settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-"));
  dirs.push(root);
  const tree = join(root, "code"),
    home = join(root, "broker");
  mkdirSync(tree);
  let now = Date.now();
  const time = () => now;
  const tick = (ms: number) => {
    now += ms;
  };
  initAuthority(home, tree, {
    enabled: [
      "capture",
      "share",
      "bodies",
      "team",
      "sql",
      "state",
      "score",
      "evidence",
      "tools",
      "packets",
      "import",
    ],
    standing: kinds,
    bodyKinds: kinds,
    retentionMs: 60000,
    quotaBytes: 32 * 1024 * 1024,
    allowedTools: ["pricing", "units", "hint"].map((name) => ({
      name,
      tags: [name],
      description: name,
      schema: hash(name),
    })),
    ...settings,
  });
  const grant = (props: Record<string, unknown> = {}) =>
    issue(home, { ...common, tree, expires: now + 86400000, ...props }, now);
  const a = grant(),
    b = grant({ actor: "two", nativeSession: "successor", roles: ["read"], host: "codex" });
  const send = (token: string, op: string, params: object = {}, requestId: string = randomUUID()) =>
    execute(home, token, { schema, op, requestId, params }, time);
  const call = (op: string, params: object = {}, requestId?: string) =>
    send(a.token, op, params, requestId).items[0] as any;
  const shared = (op: string, p: object = {}) => send(b.token, op, { ...p, audience: "project" }).items as any[];
  const result = (text: string, p: object = {}) =>
    call("result", { action: "read", outcome: "success", text, ...p });
  return { tree, home, time, tick, a, b, grant, send, call, shared, result };
}
const claim = (value: string, opts: object = {}) => ({
  kind: "claim",
  text: "working interpretation",
  fact: { subject: "proxy", predicate: "status", value },
  falsifier: "check upstream",
  terms: ["hint"],
  evidence: [],
  ...opts,
});
const measurement = (value: string, opts: object = {}) => ({
  fact: { subject: "proxy", predicate: "status", value },
  ...opts,
});

describe("authority and archive", () => {
  it("rejects ungranted features, duplicated JSON keys, forged witness and changed identity", () => {
    const f = setup({ enabled: [] });
    expect(() => f.result("not allowed")).toThrow("UNSUPPORTED");
    expect(() => f.send("bogus", "sessions", {})).toThrow("UNAUTHENTICATED");
    expect(() => f.grant({ actor: "other" })).toThrow("KEY_REUSED");
    expect(() => decode('{"m":{"k":"a","\\u006b":"b"}}')).toThrow("INVALID");
    expect(() => decode('{"n":9007199254740993}')).toThrow("INVALID");
    const g = setup();
    expect(() => g.send(g.b.token, "measurement", measurement("fake"))).toThrow("UNSUPPORTED");
    expect(() => g.call("capture", { kind: "proposal", action: "a", witness: "executor" })).toThrow("INVALID");
    expect(() =>
      g.send(g.b.token, "query", { audience: "project", sql: "select * from events", actor: "one" }),
    ).toThrow();
    revoke(g.home, g.a.key);
    expect(() => g.call("sessions")).toThrow("UNAUTHENTICATED");
  });

  it("preserves empty, null, invalid UTF-8 and multi-page evidence with exact text boundaries", () => {
    const f = setup();
    const ref = f.result("").ref;
    expect(f.call("read", { ref })).toMatchObject({ content: "", size: 0, sha256: hash("") });
    const data = Buffer.from([0, 255, 1, 2]);
    const binary = f.call("result", { action: "blob", outcome: "failure", base64: data.toString("base64") });
    expect(f.call("read", binaryRef(binary))).toMatchObject({ content: data.toString("base64") });
    function binaryRef(b: { ref: string }) {
      return { ref: b.ref };
    }
    expect(() => f.call("read", { ref: binary.ref, encoding: "text" })).toThrow("BYTE_BOUNDARY");
    const content = "x".repeat(65535) + "€e\u0301😀";
    const e = f.result(content);
    const left = f.call("read", { ref: e.ref });
    const right = f.call("read", { ref: e.ref, lo: 65536 });
    expect(
      Buffer.concat([Buffer.from(left.content, "base64"), Buffer.from(right.content, "base64")]).toString(),
    ).toBe(content);
    const span = (lo: number, hi: number) => f.call("read", { ref: e.ref, lo, hi, encoding: "text" }).content;
    expect(span(65535, 65545)).toBe("€e\u0301😀");
    expect(span(65538, 65538)).toBe("");
    for (const [lo, hi] of [
      [65535, 65536],
      [65536, 65536],
      [65537, 65538],
      [65538, 65539],
      [65539, 65539],
      [65541, 65542],
    ]) {
      expect(() => span(lo, hi)).toThrow("BYTE_BOUNDARY");
    }
    expect(() => span(0, 65537)).toThrow("LIMIT");
  });

  it.each([
    { prefix: "İ handover € units. ".repeat(42), hit: "ERROR", query: "error" },
    { prefix: "İ handover € units. ".repeat(145), hit: "ERROR", query: "error" },
    { prefix: "👨‍👩‍👧‍👦e\u0301 ".repeat(120), hit: "Érrór", query: "error" },
    {
      prefix: "a".repeat(65532 - Buffer.byteLength("TERROR priceIncrease Café ")) + " ",
      hit: "PRICE/UNITS",
      query: "price units",
    },
    { prefix: "\u0001".repeat(286) + "\0after a nul ", hit: "ERROR", query: "error" },
  ])("anchors search card %# with original UTF-8 offsets for $hit", ({ prefix, hit, query }) => {
    const f = setup();
    const before = "TERROR priceIncrease Café " + prefix;
    const body = before + hit + " " + "👩🏽‍🔬e\u0301 ".repeat(64);
    const start = Buffer.byteLength(before);
    f.result(body);
    f.result("private " + hit, { private: true });
    const params = { audience: "project", terms: ["unmatched", query] };
    const [card] = f.shared("search", params);
    expect(f.shared("search", params)).toEqual([card]);
    const [lo, hi] = card.range;
    expect(card.snippet).toContain(hit);
    expect(lo).toBeGreaterThan(0);
    expect(lo).toBeLessThanOrEqual(start);
    expect(hi).toBeGreaterThanOrEqual(start + Buffer.byteLength(hit));
    expect(hi - lo).toBeLessThanOrEqual(256);
    expect(Buffer.from(card.snippet)).toEqual(Buffer.from(body).subarray(lo, hi));
    expect(f.shared("read", { ref: card.ref, lo, hi, encoding: "text" })[0].content).toBe(card.snippet);
    const select = f.send(f.b.token, "select", params);
    expect(select.items).toEqual([card]);
    expect(f.shared("search", { ...params, selection: select.selection })).toEqual([card]);
    expect(f.shared("investigate", params)[0].evidence[0]).toMatchObject(card);
    expect(f.shared("suggest", params)[0].raw.evidence[0]).toEqual(card);
  });

  it("keeps an unrenderable matched grapheme intact and exposes its exact start", () => {
    const f = setup();
    const before = "€ safe offset ";
    const cluster = "x" + "\u0301".repeat(140);
    f.result(before + cluster + " after");
    const [hit] = f.shared("search", { terms: ["x"] });
    const lo = Buffer.byteLength(before);
    expect(hit).toMatchObject({ snippet: null, range: [lo, lo] });
    const [opened] = f.shared("read", { ref: hit.ref, lo, hi: lo + Buffer.byteLength(cluster), encoding: "text" });
    expect(opened.content).toBe(cluster);
  });

  it("retries, conflicting receipts, missing intervals, quota and explicit coverage", () => {
    const f = setup({ quotaBytes: 1024 });
    const p = { action: "r", turn: "t", outcome: "failure", pos: 1, nativeKey: "origin", text: "unit failure" };
    const first = f.call("result", p, "retry");
    expect(f.call("result", p, "retry")).toEqual(first);
    expect(f.call("result", p, "alias")).toEqual(first);
    expect(() => f.call("result", { ...p, text: "changed" }, "retry")).toThrow("KEY_REUSED");
    expect(() => f.call("result", { ...p, pos: 5, nativeKey: "other" }, "future")).toThrow("RESYNC");
    f.call("capture", { kind: "gap", pos: 2, gapEnd: 4 });
    expect(f.result("a".repeat(1030), { pos: 5 })).toMatchObject({ fidelity: "metadata", warning: "body quota" });
    expect(f.call("coverage").reason).toContain("gap");
    const secret = f.result("Authorization: private");
    expect(secret.warning).toBe("body withheld");
    expect(() => f.call("read", { ref: secret.ref })).toThrow("UNAVAILABLE");
    expect(f.shared("search", { terms: ["private"] })).toEqual([]);
    expect(() => f.call("capture", { kind: "input", text: { nested: "unsafe" } })).toThrow("INVALID");
  });

  it("isolates private counts, index, challenge, status and pages while cursors freeze order", () => {
    const f = setup();
    const belief = f.call("report", claim("missing"));
    f.result("hint routing");
    f.result("raw routing");
    const page = f.send(f.b.token, "search", { audience: "project", terms: ["routing"], limit: 1 });
    const publicBefore = f.shared("search", { terms: ["routing"] });
    f.result("routing routing routing", { private: true });
    f.call("challenge", { claim: belief.ref, reason: "private contradiction", private: true, evidence: [] });
    expect(f.call("state").status).toBe("questioned");
    expect(f.shared("state")[0].status).toBe("working");
    expect(f.shared("search", { terms: ["routing"] })).toEqual(publicBefore);
    f.result("routing fourth");
    expect(f.shared("search", { terms: ["routing"], limit: 1, cursor: page.next })).toEqual(publicBefore.slice(1));
    expect(() => f.shared("search", { terms: ["new"], cursor: page.next, limit: 1 })).toThrow("STALE_VIEW");
    expect(() => f.shared("read", { ref: belief.ref })).toThrow("UNAVAILABLE");
    f.tick(61000);
    expect(() => f.shared("search", { terms: ["routing"], limit: 1, cursor: page.next })).toThrow("STALE_VIEW");
    expect(f.shared("search", { terms: ["routing"] })).toEqual([]);
  });

  it("withdraws owner and shared derivatives, refuses restored files and suppressed replay", () => {
    const f = setup();
    f.call("withdraw", { nativeKey: "future" });
    expect(() => f.result("late", { nativeKey: "future" })).toThrow("FENCED");
    const e = f.result("observed", { nativeKey: "k" });
    const c = f.call("report", claim("missing", { evidence: [{ ref: e.ref, range: [0, 8] }] }));
    const peer = f.shared("search", { terms: ["observed"] })[0];
    const db = openAuthority(f.home);
    const { name } = db.prepare("SELECT name FROM vaults WHERE audience='project'").get()!;
    db.close();
    const live = join(f.home, name + ".sqlite");
    const old = join(f.home, "backup.sqlite");
    copyFileSync(live, old);
    f.call("withdraw", { ref: e.ref });
    expect(() => f.call("read", { ref: c.ref })).toThrow("UNAVAILABLE");
    expect(() => f.shared("read", { ref: peer.ref })).toThrow("UNAVAILABLE");
    expect(() => f.result("observed", { nativeKey: "k" })).toThrow("FENCED");
    copyFileSync(old, live);
    expect(() => f.shared("sessions")).toThrow("FENCED");
  });

  it.each([
    { standing: [], first: "proposal" },
    { standing: [], first: "result" },
    { standing: ["proposal"], first: "proposal" },
    { standing: ["result"], first: "result" },
    { standing: ["proposal", "result"], first: "proposal" },
  ])("joins approved actions with $standing standing and $first first", ({ standing, first }) => {
    const f = setup({ standing });
    const fields = { turn: "native-turn", step: "native-step", action: "native-action", call: "native-call" };
    const proposal = f.call("capture", {
      ...fields,
      kind: "proposal",
      grounding: { status: "cited", sources: [{ resource: "policy", revision: "v1", property: "fees" }] },
    });
    f.result("withheld", { ...fields, private: true, outcome: "success" });
    const result = f.result("rejected", { ...fields, outcome: "failure" });
    const owner = f.call("turns", { session: proposal.session }).events[0];
    const release = (ref: string) => f.call("release", { ref }).ref;
    const order = first === "proposal" ? [proposal, result] : [result, proposal];
    const published = order.map((event) => release(event.ref));
    expect(order.map((event) => release(event.ref))).toEqual(published);
    const [session] = f.shared("sessions");
    expect(session.session_ref).not.toBe(proposal.session);
    const turns = f.shared("turns", { session: session.session_ref });
    expect(turns).toHaveLength(1);
    const events = turns[0].events;
    expect(events.map((e: any) => e.ref)).toEqual(published);
    expect(events.map((e: any) => e.ordinal)).toEqual([1, 2]);
    expect(turns[0].status).toBe("observed");
    for (const key of ["turn_ref", "step_ref", "call_ref", "action_ref"]) {
      expect(events[0][key]).toBeTruthy();
      expect(events[0][key]).toBe(events[1][key]);
      expect(JSON.stringify(turns)).not.toContain(owner[key]);
    }
    for (const raw of Object.values(fields)) expect(JSON.stringify(turns)).not.toContain(raw);
    expect(f.shared("sources", { resource: "policy" })[0]).toMatchObject({
      action_ref: events[0].action_ref,
      result: "failure",
      basis_ref: release(proposal.ref),
    });
    expect(f.shared("query", { sql: "SELECT action_ref, outcome_ref, result FROM actions" })[0].rows).toEqual([
      [events[0].action_ref, release(result.ref), "failure"],
    ]);
    f.call("withdraw", { ref: result.ref });
    expect(f.shared("sources", { resource: "policy" })[0].result).toBe("unknown");
  });

  it("manually releases an event without exposing the original handle and retires cursors on rotation", () => {
    const f = setup({ standing: [] });
    const e = f.result("units");
    expect(f.shared("search", { terms: ["units"] })).toHaveLength(0);
    const receipt = f.call("release", { ref: e.ref });
    expect(f.call("release", { ref: e.ref })).toEqual(receipt);
    expect(receipt.ref).not.toEqual(e.ref);
    expect(f.shared("read", { ref: receipt.ref, encoding: "text" })[0].content).toBe("units");
    f.call("rebuild");
    expect(f.call("read", { ref: e.ref, encoding: "text" }).content).toBe("units");
    f.call("rotate");
    expect(() => f.call("read", { ref: e.ref })).toThrow("UNAVAILABLE");
    expect(f.call("search", { terms: ["units"] }).ref).not.toBe(e.ref);
  });

  it("terminates a slow query once, discards partial output and keeps authorized reads usable", async () => {
    const f = setup();
    const { ref } = f.result("approved");
    const valid = { sql: "SELECT text FROM events LIMIT 1" };
    expect(f.call("query", valid).rows).toEqual([["approved"]]);
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const launch = vi.mocked(spawnSync).mockClear();
    launch.mockImplementationOnce((_command, _args, options) => {
      expect(options).toMatchObject({ timeout: 500, killSignal: "SIGKILL" });
      const slow =
        'process.stdin.resume();console.log("{}");console.error("worker details");setTimeout(()=>{},3000)';
      const stopped = real.spawnSync(process.execPath, ["-e", slow], options);
      expect(stopped.error).toMatchObject({ code: "ETIMEDOUT" });
      return stopped;
    });
    expect(() => f.call("query", valid)).toThrow(
      expect.objectContaining({ message: "BUSY", reason: "QUERY_TIMEOUT" }),
    );
    expect(launch).toHaveBeenCalledTimes(1);
    expect(f.call("sessions").session_ref).toBeTruthy();
    expect(f.call("read", { ref, encoding: "text" }).content).toBe("approved");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(() => f.call("query", { sql: "PRAGMA database_list" })).toThrow(/^QUERY_REJECTED$/);
    expect(f.call("query", valid).rows).toEqual([["approved"]]);
  });

  it("stops an aggregate at its instruction budget without serving a partial count", () => {
    const f = setup();
    for (let i = 0; i < 12; i++) f.result("sample");
    const sql =
      "SELECT count(*) FROM events AS a JOIN events AS b JOIN events AS c JOIN events AS d JOIN events AS e";
    expect(() => f.call("query", { sql })).toThrow(/^LIMIT$/);
    expect(f.call("query", { sql: "SELECT count(*) FROM events" }).rows).toEqual([[12]]);
  });

  it("runs only a bounded authorized SQL window in a separate worker", () => {
    const f = setup();
    f.result("first");
    const sql =
      "SELECT e.ref, e.text FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 25";
    expect(f.call("query", { sql, bindings: ["result"] }).rows[0][1]).toBe("first");
    for (const bad of [
      "SELECT * FROM events; DELETE FROM events",
      "SELECT * FROM sqlite_schema",
      "SELECT random() FROM events",
      "SELECT load_extension(?)",
      "PRAGMA database_list",
      "WITH RECURSIVE t(x) AS (SELECT 1) SELECT * FROM t",
      "SELECT * FROM events WHERE kind='result'",
      "SELECT * FROM grants",
      "SELECT * FROM pragma_table_list()",
    ]) {
      expect(() => f.call("query", { sql: bad })).toThrow("QUERY_REJECTED");
    }
    expect(f.shared("sessions").length).toBe(1);
  });
});

describe("grounding, revision and feedback", () => {
  it("resolves target-specific overlaps, preserves mapping revisions and links corrections to independent results", () => {
    const f = setup();
    mkdirSync(join(f.tree, ".claude"));
    const config = join(f.tree, ".claude/decision-wiki.json");
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        modules: { all: { globs: ["src/**"] }, billing: { globs: ["src/invoice*"] } },
      }),
    );
    const source = { resource: "handbook/units", revision: "v1", locator: "p42", property: "units" };
    f.call("capture", { kind: "session_start" });
    const action = f.call("capture", {
      kind: "proposal",
      action: "a",
      targets: ["src/invoice.ts", "src/invoice2.ts", "other"],
      grounding: {
        status: "cited",
        sources: [
          { ...source, target: "src/invoice.ts" },
          { ...source, target: "src/invoice2.ts" },
        ],
      },
    });
    f.call("result", { action: "a", outcome: "failure", text: "wrong units" });
    const list = f.shared("sources", { resource: source.resource });
    expect(list).toHaveLength(2);
    for (const link of list) expect(f.shared("sources", { module: link.module_ref })).toEqual([link]);
    expect(list[0].result).toBe("failure");
    const prior = list[0].module_ref;
    writeFileSync(config, JSON.stringify({ version: 1, modules: { renamed: { globs: ["src/**"] } } }));
    expect(f.shared("sources", { module: prior })).toHaveLength(1);
    f.call("ground", { proposal: action.ref, replaces: action.ref, grounding: { status: "unknown" } });
    expect(f.shared("sources", { module: prior })).toHaveLength(0);
    expect(f.shared("query", { sql: "SELECT grounding_status, result FROM actions LIMIT 20" })[0].rows).toEqual([
      ["unknown", "failure"],
    ]);
    expect(f.call("capture", { kind: "proposal", action: "b" }).grounding).toBe("unreported");
    expect(f.call("capture", { kind: "proposal", action: "c", grounding: { status: "none" } }).grounding).toBe(
      "none",
    );
    expect(() =>
      f.call("capture", { kind: "proposal", action: "d", grounding: { status: "cited", sources: [] } }),
    ).toThrow("INVALID");
    expect(f.call("coverage").state).toBe("partial");
  });
  it("reorders both lanes with one hypothesis, then immediately suspends its transitive influence", () => {
    const f = setup();
    const raw = f.result("pricing baseline");
    const hint = f.result("hint recommended diagnostic");
    const c = f.call("report", claim("missing"));
    const q = { terms: ["pricing"], mode: "full", claim: c.ref };
    const fresh = f.call("suggest", q);
    expect(fresh.evidence[0].ref).toBe(hint.ref);
    expect(fresh.tools[0]).toBe("hint");
    expect(fresh.raw.evidence[0].ref).toBe(raw.ref);
    expect(f.call("suggest", { ...q, ref: raw.ref, tool: "pricing" }).tools).toEqual(["pricing"]);
    f.call("report", claim("missing", { evidence: [{ ref: c.ref }] }));
    const { token } = f.call("packet");
    expect(f.call("exposure", { token, phase: "offered" })).toMatchObject({ phase: "offered" });
    f.call("challenge", { claim: c.ref, reason: "counterexample", evidence: [{ ref: raw.ref }], validForMs: 100 });
    expect(f.call("suggest", q).hypothesis).toBeNull();
    expect(() => f.call("exposure", { token, phase: "submitted" })).toThrow("STALE_VIEW");
    expect(f.shared("state").map((c) => c.status)).toEqual(["questioned", "stale"]);
    f.tick(101);
    expect(f.shared("state").map((c) => c.status)).toEqual(["questioned", "stale"]);
    f.call("rebuild");
    expect(f.call("state").status).toBe("questioned");
  });
  it("collapses repeated origins and never revives an old claim after contrary proof expires", () => {
    const f = setup();
    f.call("measurement", measurement("on"));
    f.call("measurement", measurement("on"));
    f.call("report", claim("on"));
    expect(f.call("state")).toMatchObject({ status: "working", origins: 1 });
    const other = f.grant({ nativeSession: "other", origin: "different-test" });
    f.send(other.token, "measurement", measurement("on"));
    expect(f.call("state")).toMatchObject({ status: "verified", origins: 2 });
    f.call("measurement", measurement("off", { validForMs: 10 }));
    f.tick(11);
    expect(f.call("state").status).toBe("refuted");
    expect(f.call("suggest", { terms: ["pricing"], mode: "full" }).hypothesis).toBeNull();
  });
  it("retains explicit evidence order and protects six raw positions in the bounded control", () => {
    const raw = Array.from({ length: 10 }, (_, i) => "r" + i);
    expect(lane(raw, ["x"], [], 8, "one").selected).toEqual([...raw.slice(0, 6), "x", "r6"]);
    expect(lane(raw, ["x"], ["counter"], 2, "full").selected).toEqual(["counter", "x"]);
    expect(lane(raw, ["x"], [], 8, "raw").selected).toEqual(raw.slice(0, 8));
  });
});
it("does not turn a measurement about an unrelated proposition into a mandatory recheck", () => {
  const f = setup();
  const hit = f.result("pricing baseline");
  const claimRef = f.call("report", claim("missing")).ref;
  f.call("measurement", { fact: { subject: "cache", predicate: "enabled", value: "yes" } });
  const suggested = f.call("suggest", { terms: ["pricing"], claim: claimRef, mode: "raw", limit: 1 });
  expect(suggested.evidence[0].ref).toBe(hit.ref);
  expect(suggested.tools).toEqual(["pricing"]);
});

it("imports a contiguous authorized journal by sequence and rejects holes and rewinds", async () => {
  const f = setup();
  const importer = f.grant({
    host: "hub",
    nativeSession: "journal",
    workspace: "w",
    hubAgent: "A",
    controls: ["message_posted"],
    roles: ["import", "observe"],
  });
  const event = (sequence: number) => ({
    sequence,
    eventId: "m" + sequence,
    type: "message_posted",
    data: { text: "omitted" },
    aggregateRevision: 7,
  });
  const send = (events: unknown[], head?: number) =>
    importPage(
      f.home,
      importer.token,
      async (method, args) => {
        expect(method).toBe("readWorkspaceEvents");
        expect(args.workspaceId).toBe("w");
        return { events };
      },
      { startAfter: 58, head },
    );
  await expect(send([event(59), event(61)], 61)).rejects.toThrow("INCOMPLETE");
  expect(f.call("sessions")).toBeUndefined();
  await expect(send([event(59), event(60)], 60)).resolves.toEqual({
    after: 60,
    closed: true,
    coverage: "permitted event types only",
  });
  expect(f.call("query", { sql: "SELECT kind, text FROM events LIMIT 20" }).rows).toEqual([
    ["hub_event", null],
    ["hub_event", null],
  ]);
  await expect(send([], 59)).rejects.toThrow("INCOMPLETE");
  await expect(send([], 61)).rejects.toThrow("INCOMPLETE");
  await expect(send([])).resolves.toMatchObject({ after: 60, closed: false });
});
