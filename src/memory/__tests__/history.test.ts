import { describe, it, expect } from "vitest";
import { copyFileSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseWire, sha } from "../common.js";
import { atomic, configure, revoke } from "../control.js";
import { handle, observe, protocol } from "../service.js";
import { PAGE, Vault } from "../vault.js";
import { scenario } from "./fixture.js";

describe("admission and exact recovery", () => {
  it("is inert by default and never trusts a claimed principal or author role", (t) => {
    const s = scenario();
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "read"]);
    expect(() => s.act(a, "capture", { kind: "output", body: "not authorized" })).toThrow("UNSUPPORTED");
    expect(() => s.act(a, "query", { sql: "SELECT * FROM events" })).toThrow("UNSUPPORTED");
    expect(() => s.act(a, "search", { audience: "project", terms: ["missing"] })).toThrow("UNSUPPORTED");
    configure(s.owner, { features: ["capture"] });
    expect(() => s.act(a, "capture", { kind: "verified_result", action: "fake", result: "success" })).toThrow(
      "UNAUTHENTICATED",
    );
    expect(
      handle(a, { schema: protocol, requestId: "bad", op: "read", params: { principal: "b" } }),
    ).toMatchObject({ error: "INVALID" });
    const metadata = s.act(a, "capture", { kind: "output", body: "not authorized" });
    expect(metadata.fidelity).toBe("metadata");
    expect(() => s.act(a, "read", { ref: metadata.ref })).toThrow("UNAVAILABLE");
    expect(() => parseWire('{"op":"a","\\u006fp":"b"}')).toThrow("INVALID");
    expect(() => parseWire('{"size":9007199254740992}')).toThrow("INVALID");
    expect(() => parseWire('{"size":1e999}')).toThrow("INVALID");
    const guessed = { ...a, token: "no" };
    expect(() => s.act(guessed, "sessions")).toThrow("UNAUTHENTICATED");
  });

  it("reassembles permitted bytes and rejects partial scalars, grapheme cuts and corrupted chunks", (t) => {
    const s = scenario({ features: ["capture", "binary", "text"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["executor", "read"], { bodyKinds: ["test_result"] });
    const write = (action: string, data: object) =>
      s.act(a, "capture", { kind: "test_result", action, result: "failure", ...data }).ref;
    const read = (ref: string, lo?: number, hi?: number, encoding = "text") =>
      s.act(a, "read", { ref, lo, hi, encoding }).items[0];
    const text = "a".repeat(PAGE - 1) + "€e\u0301😀";
    const ref = write("unicode", { body: text });
    expect(read(ref, PAGE - 1, PAGE + 9).data).toBe("€e\u0301😀");
    expect(read(ref, PAGE + 2, PAGE + 2).data).toBe("");
    for (const [lo, hi] of [
      [0, PAGE],
      [PAGE, PAGE],
      [PAGE + 2, PAGE + 3],
      [PAGE + 6, PAGE + 7],
    ]) {
      expect(() => read(ref, lo, hi)).toThrow("BYTE_BOUNDARY");
    }
    expect(() => read(ref, 0, PAGE + 1)).toThrow("LIMIT");
    const parts = [read(ref, 0, PAGE, "base64"), read(ref, PAGE, undefined, "base64")];
    expect(Buffer.concat(parts.map((p) => Buffer.from(p.data, "base64"))).toString()).toBe(text);
    expect(parts[0].digest).toBe(sha(text));
    expect(read(write("empty", { body: "" })).length).toBe(0);
    const binary = write("binary", { base64: "AP8A" });
    expect(read(binary, 0, 3, "base64").data).toBe("AP8A");
    expect(() => read(binary)).toThrow("BYTE_BOUNDARY");
    atomic(a, (c) => {
      const v = new Vault(c, "private");
      v.run("DELETE FROM v.parts WHERE eid=? AND n=0", v.resolve(ref).eid);
    });
    expect(() => read(ref, 0, 1)).toThrow("UNAVAILABLE");
  });

  it("uses original UTF-8 offsets for folded, accented and combining FTS hits", (t) => {
    const s = scenario({ features: ["capture", "text"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("actor", ["observer", "read"], { bodyKinds: ["output"] });
    for (const [term, word] of [
      ["error", "ERROR"],
      ["cafe", "Cafe\u0301"],
      ["resume", "Résumé"],
    ]) {
      const prefix = (term === "cafe" ? "\u0001" : "") + "İ ".repeat(334);
      const body = prefix + word + " " + "😀".repeat(100);
      s.act(a, "capture", { kind: "output", body });
      const hit = s.act(a, "search", { terms: [term] }).items[0];
      const [lo, hi] = hit.range;
      expect(hi - lo).toBeLessThanOrEqual(256);
      expect(lo).toBeLessThanOrEqual(Buffer.byteLength(prefix));
      expect(hi).toBeGreaterThanOrEqual(Buffer.byteLength(prefix + word));
      expect(hit.snippet).toContain(word);
      expect(s.act(a, "read", { ref: hit.ref, lo, hi, encoding: "text" }).items[0].data).toBe(hit.snippet);
      expect(Buffer.from(body).subarray(lo, hi)).toEqual(Buffer.from(hit.snippet));
    }
  });

  it("keeps stream order, sealed history, gaps, replay fences and immutable cursor ranking", (t) => {
    const s = scenario({ features: ["capture", "text", "query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "read", "withdraw"], { bodyKinds: ["output"] });
    const push = (p: object, k: string) => s.act(a, "capture", { kind: "output", body: "invoice", ...p }, k);
    const r = push({ position: 1 }, "first");
    expect(push({ position: 1 }, "first")).toEqual(r);
    expect(() => push({ position: 1, body: "different" }, "first")).toThrow("KEY_REUSED");
    expect(() => push({ position: 3 }, "hole")).toThrow("RESYNC");
    s.act(a, "capture", { kind: "gap", position: 2, end: 3 });
    push({ position: 4 }, "next");
    const get = (p = {}) => s.act(a, "search", { terms: ["invoice"], limit: 1, ...p });
    const first = get();
    push({ position: 5, body: "invoice invoice" }, "last");
    const second = get({ cursor: first.next });
    expect(second.view).toBe(first.view);
    expect(second.truncated).toBe(false);
    expect(second.items[0].ref).not.toEqual(first.items[0].ref);
    expect(() => get({ cursor: first.next, terms: ["different"] })).toThrow("STALE_VIEW");
    expect(s.act(a, "sessions").items[0].coverage).toBe("partial");
    s.act(a, "withdrawEvidence", { ref: r.ref });
    expect(() => get({ cursor: first.next })).toThrow("STALE_VIEW");
    expect(() => push({ position: 1 }, "first")).toThrow("FENCED");
    s.act(a, "capture", { kind: "close" });
    expect(() => push({}, "fresh")).toThrow("FENCED");
  });

  it("remembers a denied upstream source across session aliases, replay and a new writer incarnation", (t) => {
    const s = scenario({ features: ["capture", "text", "share", "team"] });
    t.onTestFinished(s.dispose);
    const issue = () =>
      s.issue("owner", ["observer", "withdraw", "team", "read"], {
        sourceEpoch: "upstream",
        shareKinds: ["output"],
        bodyKinds: ["output"],
      });
    const a = issue(),
      successor = issue(),
      other = s.issue("other", ["team", "withdraw"]);
    const send = (login: typeof a, nativeKey: string) =>
      s.act(login, "capture", { kind: "output", nativeKey, body: "sample" }, nativeKey);
    s.act(a, "suppressSource", { nativeKey: "first" });
    expect(() => send(successor, "first")).toThrow("FENCED");
    const second = send(a, "second");
    expect(send(successor, "second").ref).toBe(second.ref);
    expect(() => s.act(other, "withdrawEvidence", { audience: "project", ref: second.published })).toThrow(
      "UNAVAILABLE",
    );
    s.act(a, "withdrawEvidence", { audience: "project", ref: second.published });
    expect(s.act(a, "read", { ref: second.ref, encoding: "text" }).items[0].data).toBe("sample");
    expect(s.act(other, "search", { audience: "project", terms: ["sample"] }).items).toEqual([]);
    s.act(a, "suppressSource", { nativeKey: "second" });
    s.act(a, "rebuild");
    expect(() => send(successor, "second")).toThrow("FENCED");
  });
  it("withholds secret classes before indexing and retains failure metadata at quota", (t) => {
    const s = scenario({ features: ["capture", "text"], quotaBytes: 1024 });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "read"], { bodyKinds: ["output"] });
    const sentinel = "UNARCHIVABLE_MARKER";
    for (const forbidden of [
      "a".repeat(65531) + "password=" + sentinel,
      JSON.stringify({ inner: { token: sentinel } }),
      Buffer.from("Authorization: " + sentinel).toString("base64"),
      "/Users/example/" + sentinel,
      "## Reversal conditions\n" + sentinel,
    ]) {
      expect(() => s.act(a, "capture", { kind: "output", body: forbidden })).toThrow("UNAVAILABLE");
    }
    const fallback = s.act(a, "capture", { kind: "output", body: "k".repeat(2048) });
    expect(fallback.fidelity).toBe("quota");
    expect(s.act(a, "coverage").items[0].status).toBe("partial");
    for (const file of readdirSync(a.root))
      expect(readFileSync(join(a.root, file)).includes(sentinel)).toBe(false);
  });

  it("rejects a restored stale audience file and retires old handles on verified rebuild", (t) => {
    const s = scenario({ features: ["capture", "text"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "read", "withdraw"], { bodyKinds: ["output"] });
    const r = s.act(a, "capture", { kind: "output", body: "test" });
    const db = join(a.root, r.ref.split("/")[4] + ".sqlite");
    const backup = join(s.base, "old.sqlite");
    copyFileSync(db, backup);
    s.act(a, "rebuild");
    expect(() => s.act(a, "read", { ref: r.ref })).toThrow("UNAVAILABLE");
    expect(s.act(a, "search", { terms: ["test"] }).items[0].ref).not.toBe(r.ref);
    copyFileSync(backup, db);
    expect(() => s.act(a, "sessions")).toThrow("FENCED");
  });
});

describe("privacy, observation and grounding", () => {
  it("issues separate private and public addresses, withdraws both, and isolates rank and grant changes", (t) => {
    const s = scenario({ features: ["capture", "text", "team", "share", "query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "read", "team", "publish", "withdraw"], {
      bodyKinds: ["output", "input"],
      shareKinds: ["output"],
    });
    const b = s.issue("b", ["team", "read"]);
    const team = (p = {}) => s.act(b, "search", { audience: "project", terms: ["invoice"], ...p });
    const hidden = s.act(a, "capture", { kind: "input", body: "private invoice" });
    const publicResult = s.act(a, "capture", { kind: "output", body: "invoice public evidence" });
    expect(publicResult.ref).not.toBe(publicResult.published);
    const snapshot = team();
    for (let i = 0; i < 12; i++) s.act(a, "capture", { kind: "input", body: "private invoice private" });
    expect(team()).toEqual(snapshot);
    expect(() => s.act(b, "read", { ref: publicResult.ref, audience: "project" })).toThrow("UNAVAILABLE");
    expect(() => s.act(b, "read", { ref: hidden.ref })).toThrow("UNAVAILABLE");
    const fresh = s.act(a, "publishEvidence", { ref: hidden.ref });
    expect(s.act(b, "read", { ref: fresh.ref, audience: "project", encoding: "text" }).items[0].data).toBe(
      "private invoice",
    );
    configure(s.owner, { features: ["team"] });
    s.act(a, "withdrawEvidence", { ref: hidden.ref });
    expect(() => s.act(b, "read", { ref: fresh.ref, audience: "project" })).toThrow("UNAVAILABLE");
    revoke(s.owner, b.grant);
    expect(() => team()).toThrow("UNAUTHENTICATED");
  });

  it("binds native callbacks separately per host and child and never infers execution", (t) => {
    const s = scenario({ features: ["capture", "team", "share", "query"] });
    t.onTestFinished(s.dispose);
    const reader = s.issue("b", ["team"]);
    for (const host of ["claude", "codex"] as const)
      for (const child of ["child", undefined]) {
        const a = s.issue("same", ["observer"], {
          native: "same",
          host,
          child,
          shareKinds: ["start", "proposal", "stop", "returned", "close"],
        });
        const callback = (event: string, more = {}) =>
          observe(a, { session_id: "same", agent_id: child, cwd: s.tree, hook_event_name: event, ...more });
        callback("SessionStart");
        callback("PreToolUse", { tool_use_id: "call", tool_input: { command: "private!" } });
        callback("PostToolUse", { tool_use_id: "call", tool_response: "private!" });
        callback("Stop");
        if (host === "claude") callback("SessionEnd");
        expect(() => callback("SessionStart", { session_id: "different" })).toThrow("UNAUTHENTICATED");
      }
    const sql = (stmt: string) => s.act(reader, "query", { audience: "project", sql: stmt }).items;
    expect(sql("SELECT * FROM sessions")).toHaveLength(4);
    expect(sql("SELECT kind,count(*) AS n FROM events GROUP BY kind")).toContainEqual({ kind: "stop", n: 4 });
    expect(sql("SELECT result,grounding_status FROM actions")).toEqual(
      Array(4).fill({ result: "unknown", grounding_status: "unreported" }),
    );
  });

  it("keeps historical maps, overlap, explicit none, ground correction and actual failure separate", (t) => {
    const s = scenario({ features: ["capture", "text", "query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["observer", "report", "read", "executor"], { mapper: true });
    mkdirSync(join(s.tree, ".claude"));
    const config = join(s.tree, ".claude/decision-wiki.json");
    const module = { globs: ["src/**"] };
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        modules: { invoice: module, core: module, pricing: { globs: ["other/**"] } },
      }),
    );
    const proposal = s.act(a, "capture", {
      kind: "proposal",
      targets: ["src/x", "src/y", "other/z"],
      action: "a",
      grounding: { status: "none" },
    });
    writeFileSync(config, JSON.stringify({ version: 1, modules: { renamed: module } }));
    const citation = { resource: "k8s/jobs", revision: "v7", property: "retry" };
    const correction = {
      action: "a",
      grounding: {
        status: "cited",
        sources: [
          { ...citation, target: "src/x" },
          { ...citation, target: "src/y" },
        ],
      },
      links: [{ ref: proposal.ref, relation: "supersedes" }],
    };
    s.act(a, "ground", correction);
    expect(() => s.act(a, "ground", correction)).toThrow("FENCED");
    s.act(a, "capture", { kind: "test_result", result: "failure", action: "a" });
    expect(s.act(a, "sources", { module: "pricing" }).items).toHaveLength(0);
    expect(s.act(a, "sources", { module: "renamed" }).items).toHaveLength(0);
    const rows = s.act(a, "sources", { resource: "k8s/jobs" }).items;
    expect(rows).toHaveLength(2);
    expect(rows[0].result).toBe("failure");
    expect(
      s.act(a, "query", {
        sql: "SELECT result FROM action_sources WHERE resource_ref = ? AND relation = ? LIMIT 25",
        bindings: ["k8s/jobs", "cited"],
      }).items,
    ).toHaveLength(2);
    s.act(a, "capture", {
      kind: "proposal",
      action: "later",
      targets: ["src/x"],
      grounding: { status: "unknown" },
    });
    expect(
      s
        .act(a, "query", { sql: "SELECT grounding_status FROM actions ORDER BY grounding_status" })
        .items.map((x: any) => x.grounding_status),
    ).toEqual(["cited", "unknown"]);
  });

  it("reports a worker deadline separately from denied SQL and never returns a partial aggregate", (t) => {
    const s = scenario({ features: ["capture", "query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("worker", ["observer", "read"]);
    for (let i = 0; i < 80; i++) s.act(a, "capture", { kind: "output" });
    const run = (sql: string) =>
      handle(a, { schema: protocol, op: "query", requestId: "bounded", params: { sql } });
    const failure = { schema: protocol, requestId: "bounded" };
    const count = "SELECT count(*) AS n FROM events";
    expect(run(count)).toMatchObject({ items: [{ n: 80 }] });
    // All events have the same kind. The legal aggregate would visit 80^5
    // matches, so the real disposable worker must hit its 500 ms deadline.
    const joins = ["b", "c", "d", "e"].map((name) => ` JOIN events AS ${name} ON a.kind=${name}.kind`);
    expect(run(count + " AS a" + joins.join(""))).toEqual({ ...failure, error: "BUSY" });
    expect(run("PRAGMA database_list")).toEqual({ ...failure, error: "QUERY_REJECTED" });
    expect(run(count)).toMatchObject({ items: [{ n: 80 }] });
  });

  it("limits SQL before launch and rejects probes, comments, extra statements and unknown fields", (t) => {
    const s = scenario({ features: ["query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["read"]);
    for (const sql of [
      "PRAGMA database_list",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM events; DELETE FROM events",
      "SELECT * FROM events LIMIT 100",
      "SELECT printf(text) FROM events",
      "SELECT * FROM events JOIN events",
      "SELECT ref FROM events --",
      "WITH RECURSIVE b AS (SELECT ref FROM events) SELECT * FROM b",
      "SELECT unknown FROM events",
      "SELECT * FROM events WHERE ref='x'",
    ]) {
      expect(() => s.act(a, "query", { sql })).toThrow("QUERY_REJECTED");
    }
    expect(s.act(a, "query", { sql: "SELECT count(*) AS n FROM events" }).items).toEqual([{ n: 0 }]);
  });
});
