import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCodeModeRuntime } from "../../server-factory.js";
import { memoryAdapter } from "../adapter.js";
import { decode, hash, loadProfile, revoke, transact, uid } from "../core.js";
import { admit, capture } from "../event.js";
import { observe } from "../launcher.js";
import { Broker, wire } from "../service.js";
import { Vault } from "../vault.js";
import { fixture, type Fixture } from "./fixture.js";

let f: Fixture;
beforeEach(() => { f = fixture(); });
afterEach(() => f.clean());
const classes = ["file", "open", "stop", "close", "response", "proposal", "result", "error", "gap", "test_result",
  "compact", "return", "denied", "resume", "reset", "cancellation"];
const access = ["read", "capture", "body", "erase", "sql", "report"] as const;

describe("an independent history broker", () => {
  it("never attaches on native identity alone, rejects privileged fields and retires credentials", () => {
    const a = f.bind("one", [...access], { classes, session: "same" });
    const b = f.bind("two", ["read"], { host: "claude", session: "same" });
    const req = { schema: wire, requestId: "capture", op: "capture", params: { kind: "response", native: "n" } };
    expect(() => a.broker.call(req)).toThrow("UNSUPPORTED");
    expect(() => b.broker.call(req, true)).toThrow("UNSUPPORTED");
    expect(() => decode('{"op": "read","\\u006fp":"capture"}')).toThrow("INVALID");
    expect(() => decode('{"position":9007199254740993}')).toThrow("INVALID");
    expect(a.broker.handle(JSON.stringify({ ...req, agentId: "one" }), true)).toMatchObject({ error: "INVALID" });
    const other = join(f.root, "other");
    mkdirSync(other);
    expect(() => Broker.open(a.file, other).call(req, true)).toThrow("UNAUTHENTICATED");
    expect(() => new Broker({ dir: f.dir, token: "bad" }, f.cwd).call(req)).toThrow("UNAUTHENTICATED");
    const e = a.capture({ kind: "response", text: "check one" });
    expect(() => b.call("read", { ref: e.ref })).toThrow("UNAVAILABLE");
    expect(() => b.call("read", { ref: e.ref }, "project")).toThrow("UNSUPPORTED");
    revoke(f.dir, a.key);
    expect(() => a.call("read", { ref: e.ref })).toThrow("UNAUTHENTICATED");
  });

  it("takes a native callback census without ever capturing the host's private decision payload", () => {
    const a = f.bind("one", [...access], { host: "claude", classes, session: "parent", child: "kid" });
    const input = { session_id: "parent", agent_id: "kid", cwd: f.cwd };
    for (const hook_event_name of ["SessionStart", "PreToolUse", "PostToolUse", "Stop"]) {
      observe(a.profile, { ...input, hook_event_name, tool_name: "Edit",
        tool_use_id: hook_event_name.includes("Tool") ? "edit" : undefined,
        tool_input: { file_path: "lib/file.js", contents: "red-flag-token" }, tool_response: "PRIVATE DECISION" });
    }
    expect(() => observe(a.profile, { ...input, agent_id: "peer", hook_event_name: "Stop" })).toThrow("UNAUTHENTICATED");
    expect(a.one("sessions")).toMatchObject({ host: "claude", child: true, coverage: "partial" });
    expect(a.one("sessions").closed).toBeNull();
    expect(a.call("search", { terms: ["PRIVATE"] }).items).toEqual([]);
    expect(a.one("query", { sql: "SELECT grounding_status, result FROM actions" })).toMatchObject({
      grounding_status: "unreported", result: "unknown",
    });
  });

  it.each(["claude", "codex"])("keeps %s empty stops, nested calls, held proposals and denials distinct", host => {
    const a = f.bind("one", [...access], { host, classes, session: "session" });
    const hook = (hook_event_name: string, props: Record<string, string> = {}) =>
      observe(a.profile, { hook_event_name, session_id: "session", cwd: f.cwd, ...props });
    hook("SessionStart", { source: "startup" });
    hook("Stop", { prompt_id: "prompt" });
    expect(a.one("sessions")).toMatchObject({ coverage: "open", closed: null });
    hook("SessionStart", { source: "resume" });
    hook("PreToolUse", { tool_name: "Bash", tool_use_id: "shell" });
    const patch = { tool_name: "apply_patch", tool_use_id: "patch", parent_tool_use_id: "shell", turn_id: "turn" };
    hook("PreToolUse", patch);
    hook("PostToolUse", patch);
    hook("PreToolUse", { tool_name: "Write", tool_use_id: "held" });
    hook("PreToolUse", { tool_name: "Write", tool_use_id: "rejected" });
    a.capture({ kind: "denied", call: "rejected", action: "rejected" });
    expect(() => a.capture({ kind: "denied", result: "success" })).toThrow("INVALID");
    const session = a.one("sessions").session_ref;
    const events = a.call("turns", { session, limit: 20 }).items;
    expect(events[1]).toMatchObject({ turn_ref: "prompt", kind: "stop" });
    expect(events[5]).toMatchObject({ turn_ref: "turn", parent_call_ref: "shell", call_ref: "patch", kind: "return" });
    const gaps = a.call("coverage", { session, limit: 20 }).items;
    expect(gaps.filter((x: any) => x.reason === "missing outcome")).toHaveLength(2);
    expect(gaps.filter((x: any) => x.reason === "outcome unknown")).toHaveLength(1);
    expect(gaps.filter((x: any) => x.reason === "missing grounding")).toHaveLength(4);
    expect(a.one("query", { sql: "SELECT count(*) AS n FROM actions WHERE result = ?", values: ["unknown"] })).toEqual({ n: 3 });
    hook("SessionEnd");
    expect(a.one("sessions")).toMatchObject({ coverage: "partial", closed: expect.any(Number) });
  });

  it("survives empty and multi-chunk payloads, forbids partial UTF-8 and reassembles arbitrary bytes", () => {
    const a = f.bind("one", [...access, "binary"], { classes });
    const zero = a.capture({ kind: "response", text: "" });
    expect(a.one("read", { ref: zero.ref })).toMatchObject({ range: [0, 0], digest: hash("") });
    const body = Buffer.from("a".repeat(65535) + "🧪 units");
    const e = a.capture({ kind: "test_result", text: body.toString() });
    const hit = a.one("search", { terms: ["units"] }) as any;
    expect(hit.text).toContain("units");
    expect(a.one("read", { ref: e.ref, lo: hit.range[0], hi: hit.range[1], encoding: "text" }).body).toBe(hit.text);
    const one = a.one("read", { ref: e.ref });
    const two = a.one("read", { ref: e.ref, lo: 65536 });
    expect(Buffer.concat([one, two].map(p => Buffer.from(String(p.body), "base64"))).equals(body)).toBe(true);
    expect(() => a.call("read", { ref: e.ref, lo: 65536, encoding: "text" })).toThrow("BYTE_BOUNDARY");
    expect(() => a.call("read", { ref: e.ref, hi: 65537 })).toThrow("LIMIT");
    const binary = a.capture({ kind: "file", binary: "AP8=" });
    expect(a.one("read", { ref: binary.ref })).toMatchObject({ body: "AP8=", total: 2 });
    expect(() => a.call("read", { ref: binary.ref, encoding: "text" })).toThrow("BYTE_BOUNDARY");
  });

  it("requires two grapheme boundaries for exact text, including empty spans and page edges", () => {
    const a = f.bind("one", [...access], { classes });
    const prefix = "\uFEFF" + "x".repeat(65532);
    const clusters = ["€", "e\u0301", "👩🏽‍💻", "🇺🇸", "🇮🇹", "⚕️", "\r\n", "🚚"];
    const text = prefix + clusters.join("");
    const { ref } = a.capture({ kind: "response", text });
    const read = (lo: number, hi: number) => a.one("read", { ref, lo, hi, encoding: "text" });
    let lo = Buffer.byteLength(prefix);
    expect(read(0, lo).body).toBe(prefix);
    for (const cluster of clusters) {
      const hi = lo + Buffer.byteLength(cluster);
      expect(read(lo, lo)).toMatchObject({ body: "", range: [lo, lo], spanDigest: hash("") });
      expect(read(lo, hi)).toMatchObject({ body: cluster, range: [lo, hi], spanDigest: hash(cluster) });
      for (let cut = lo + 1; cut < hi; cut++) {
        expect(() => read(lo, cut)).toThrow("BYTE_BOUNDARY");
        expect(() => read(cut, hi)).toThrow("BYTE_BOUNDARY");
        expect(() => read(cut, cut)).toThrow("BYTE_BOUNDARY");
      }
      lo = hi;
    }
    expect(read(lo, lo).body).toBe("");
    const pages = [a.one("read", { ref }), a.one("read", { ref, lo: 65536 })];
    expect(Buffer.concat(pages.map(p => Buffer.from(String(p.body), "base64")))).toEqual(Buffer.from(text));
  });

  it("makes clipped search excerpts safe to reopen as text at either edge", () => {
    const a = f.bind("one", [...access], { classes });
    const right = "orchard " + "x".repeat(247) + "e\u0301";
    const left = "x".repeat(99) + "e\u0301" + " ".repeat(46) + "orchard " + "y".repeat(200);
    for (const text of [right, left]) a.capture({ kind: "response", text });
    const hits = a.call("search", { terms: ["orchard"] }).items;
    expect(hits).toHaveLength(2);
    for (const { ref, range: [lo, hi], text } of hits as any[]) {
      expect(text).toContain("orchard");
      expect(hi - lo).toBeLessThanOrEqual(256);
      expect(a.one("read", { ref, lo, hi, encoding: "text" }).body).toBe(text);
    }
  });

  it("queries, freezes and pages a history beyond 2,000 rows and 4 MiB", () => {
    const a = f.bind("one", [...access], { classes });
    // Batch the fixture's admissions in one transaction. The normal broker
    // opens a fresh process-independent transaction for each read below.
    const rare = transact(a.profile, f.cwd, s => {
      const v = new Vault(s, "private");
      const refs: string[] = [];
      for (let i = 0; i < 2001; i++) {
        const native = uid();
        const text = (i < 1998 ? "orchard" : "orchard banana") + " " + "x".repeat(2300);
        const event = admit(s, capture.parse({ native, kind: "response", text }));
        const saved = v.append(event, native, native);
        if (i >= 1998) refs.push(saved.ref);
      }
      return refs.sort();
    }, f.now);
    const broad = a.call("select", { terms: ["orchard"], limit: 1 }) as any;
    expect(broad.items).toHaveLength(1);
    expect(broad.truncated).toBe(true);
    expect((a.call("search", { terms: ["banana"], selection: broad.selection }) as any).items).toHaveLength(3);
    expect(a.one("query", { sql: "SELECT count(*) AS n FROM events LIMIT 1" })).toEqual({ n: 2001 });
    expect(a.one("coverage")).toMatchObject({ kind: "stream" });
    const selected = a.call("select", { terms: ["banana"], limit: 1 }) as any;
    const scoped = { terms: ["orchard"], selection: selected.selection, limit: 2 };
    const first = a.call("search", scoped) as any;
    expect(first.items.map((e: any) => e.ref)).toEqual(rare.slice(0, 2));
    expect(first.truncated && first.next).toBeTruthy();
    const second = a.call("search", { ...scoped, cursor: first.next }) as any;
    expect(second.items.map((e: any) => e.ref)).toEqual(rare.slice(2));
    expect(second.truncated).toBe(false);
    expect(second.next).toBeUndefined();
    expect(a.call("search", { ...scoped, kinds: ["file"] }).items).toEqual([]);
    const empty = a.call("select", { terms: ["pear"] }) as any;
    expect(a.call("search", { ...scoped, selection: empty.selection }).items).toEqual([]);
    expect(() => a.call("search", { ...scoped, selection: empty.selection, cursor: first.next })).toThrow("STALE_VIEW");
    const other = f.bind("one", ["read"]);
    expect(() => other.call("search", scoped)).toThrow("STALE_VIEW");
    f.advance(60_000);
    expect(() => a.call("search", scoped)).toThrow("STALE_VIEW");
    expect(a.call("search", { terms: ["orchard"], limit: 1 }).items).toHaveLength(1);
  });

  it("keeps selected pages bound to the reader, audience, retention cut and original expiry", () => {
    const producer = f.bind("one", [...access, "standing"], { classes, shared: ["response"] });
    const reader = f.bind("two", ["read", "team"]);
    const peer = f.bind("three", ["read", "team"]);
    const event = producer.capture({ kind: "response", text: "orchard banana" });
    producer.capture({ kind: "response", text: "orchard banana" });
    const select = () => (reader.call("select", { terms: ["banana"] }, "project") as any).selection;
    const args = { selection: select(), terms: ["orchard"], limit: 1 };
    expect(() => peer.call("search", args, "project")).toThrow("STALE_VIEW");
    expect(() => reader.call("search", args, "private")).toThrow("STALE_VIEW");
    f.advance(59_999);
    const first = reader.call("search", args, "project") as any;
    expect(first.next).toBeTruthy();
    f.advance(1);
    expect(() => reader.call("search", { ...args, cursor: first.next }, "project")).toThrow("STALE_VIEW");
    const fresh = { ...args, selection: select() };
    expect(reader.call("search", fresh, "project").items).toHaveLength(1);
    producer.call("withdraw", { ref: event.ref });
    expect(() => reader.call("search", fresh, "project")).toThrow("STALE_VIEW");
    expect(reader.call("search", { ...args, selection: select() }, "project").truncated).toBe(false);
  });

  it("preserves failed attempts and treats a native retry as one fact, including holes and explicit gaps", () => {
    const a = f.bind("one", [...access], { classes });
    const key = uid();
    const input = { kind: "open", position: 1 };
    const first = a.capture(input, key);
    expect(a.capture(input, key)).toMatchObject({ ref: first.ref, replayed: true });
    expect(() => a.capture({ ...input, kind: "close" }, key)).toThrow("KEY_REUSED");
    expect(() => a.capture({ kind: "response", position: 4 })).toThrow("RESYNC");
    a.capture({ kind: "gap", position: 2, through: 3 });
    a.capture({ kind: "error", text: "invoice failed", position: 4, result: "failure" });
    expect(a.call("coverage").items).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "observed gap" })]));
    expect(a.one("query", { sql: "SELECT count(*) AS n FROM events" })).toEqual({ n: 3 });
    a.call("withdraw", { ref: first.ref });
    expect(() => a.capture(input, key)).toThrow("UNAVAILABLE");
  });

  it("withholds unapproved metadata and body classes, including a split secret, before durable writes", () => {
    const meta = f.bind("one", ["capture", "read"], { classes });
    const e = meta.capture({ kind: "response", text: "should not enter" });
    expect(() => meta.one("read", { ref: e.ref })).toThrow("UNAVAILABLE");
    const a = f.bind("one", [...access], { classes });
    for (const body of ["a ".repeat(32765) + "authorization: STOP-MARKER", '{"nested":"STOP-MARKER"}',
      "https://example.invalid?a=STOP-MARKER", "\\u0053TOP-MARKER"]) {
      expect(() => a.capture({ kind: "response", text: body })).toThrow("WITHHELD");
    }
    for (const name of readdirSync(f.dir)) {
      const bytes = readFileSync(join(f.dir, name));
      expect(bytes.includes("STOP-MARKER")).toBe(false);
      expect(bytes.includes("should not enter")).toBe(false);
    }
  });

  it("makes disclosure, cursors, session grouping, FTS and withdrawal independent of private history", () => {
    const a = f.bind("one", [...access, "standing"], { classes, shared: ["response"] });
    const b = f.bind("two", ["read", "team", "sql"], { host: "codex" });
    const first = a.capture({ kind: "response", turn: "one", text: "units cents" });
    a.capture({ kind: "response", turn: "two", text: "units decimal" });
    const args = { terms: ["units"], limit: 1 };
    const before = b.call("search", args, "project") as any;
    expect(before.next).toBeTruthy();
    const hidden = a.capture({ kind: "response", text: "units units units HIDDEN", private: true });
    const after = b.call("search", args, "project") as any;
    expect(after.items).toEqual(before.items);
    expect(after.view).toEqual(before.view);
    expect(b.call("search", { ...args, cursor: before.next }, "project").items).toHaveLength(1);
    expect(() => b.call("search", { ...args, terms: ["cents"], cursor: before.next }, "project")).toThrow("STALE_VIEW");
    expect(() => b.call("read", { ref: hidden.ref }, "project")).toThrow("UNAVAILABLE");
    const session = b.one("sessions", {}, "project");
    expect(b.call("turns", { session: session.session_ref }, "project").items).toHaveLength(2);
    expect(first.publication).not.toEqual(first.ref);
    expect(b.one("read", { ref: first.publication, encoding: "text" }, "project").body).toBe("units cents");
    a.call("withdraw", { ref: first.ref });
    expect(() => b.call("search", { ...args, cursor: before.next }, "project")).toThrow("STALE_VIEW");
    expect(() => b.call("read", { ref: first.publication }, "project")).toThrow("UNAVAILABLE");
  });

  it("rejects a restored archive behind the independent control serial, including old references", () => {
    const a = f.bind("one", [...access], { classes });
    const e = a.capture({ kind: "response", text: "trace" });
    const vault = join(f.dir, readdirSync(f.dir).find(x => x.endsWith(".sqlite") && x !== "authority.sqlite")!);
    const copy = join(f.root, "old.sqlite");
    copyFileSync(vault, copy);
    a.call("withdraw", { ref: e.ref });
    copyFileSync(copy, vault);
    expect(() => a.call("read", { ref: e.ref })).toThrow("FENCED");
    expect(() => a.call("search", { terms: ["trace"] })).toThrow("FENCED");
  });

  it("respects a denial before arrival and after a renewed grant, repairs an empty first rollback", () => {
    const config = { classes, session: "s" };
    const a = f.bind("one", [...access], config);
    expect(() => a.capture({ kind: "response", position: 9 })).toThrow("RESYNC");
    const native = uid();
    a.one("suppress", { native });
    const next = f.bind("one", [...access], { ...config, epoch: "after" });
    expect(() => next.capture({ kind: "response", text: "private result" }, native)).toThrow("UNAVAILABLE");
    const e = next.capture({ kind: "response", text: "new result", position: 1 });
    const nonce = uid();
    expect(next.one("withdraw", { ref: e.ref }, "private", nonce)).toEqual(next.one("withdraw", { ref: e.ref }, "private", nonce));
  });

  it("records pressure and expiry without pretending a metadata receipt admits bytes", () => {
    const a = f.bind("one", [...access], { classes, quota: 10, retentionMs: 200 });
    const first = a.capture({ kind: "response", text: "012345678" });
    expect(first.warning).toBe("near quota");
    const second = a.capture({ kind: "response", text: "over quota" });
    expect(second).toMatchObject({ warning: "quota", fidelity: "metadata" });
    expect(a.one("coverage").reason).toBe("quota");
    f.advance(201);
    expect(() => a.call("read", { ref: first.ref })).toThrow("UNAVAILABLE");
    expect(a.call("sessions").items).toHaveLength(0);
  });

  it("offers typed joins, evidence handles and a strict SQL subset without a writer surface", () => {
    const a = f.bind("one", [...access], { classes });
    const initial = a.capture({ kind: "response", text: "invoice cents" });
    const follow = a.capture({ kind: "response", text: "invoice decimal", edges: [{ relation: "based_on", target: initial.ref }] });
    const query = "SELECT l.source, l.target, e.kind FROM links AS l JOIN events AS e ON e.ref = l.target WHERE l.source = ? ORDER BY l.target LIMIT 25";
    expect(a.one("query", { sql: query, values: [follow.ref] })).toEqual({ source: follow.ref, target: initial.ref, kind: "response" });
    const selected = a.call("select", { terms: ["decimal"] }) as any;
    expect(a.call("search", { terms: ["invoice"], selection: selected.selection }).items).toHaveLength(1);
    for (const sql of ["SELECT * FROM events; DROP TABLE events", "PRAGMA journal_mode", "ATTACH DATABASE ?",
      "WITH RECURSIVE d AS (SELECT 1) SELECT * FROM d", "SELECT * FROM sqlite_master",
      "SELECT load_extension(?) FROM events", "SELECT * FROM json_each(?)", "SELECT * FROM events LIMIT 100",
      "SELECT * FROM events WHERE ref = ? OR 1 = 1", "SELECT sql FROM grants", "SELECT * FROM events;"]) {
      expect(() => a.call("query", { sql })).toThrow("QUERY_REJECTED");
    }
    expect(a.one("investigate", { ref: follow.ref }).operations).toBe(2);
  });

  it("discards a timed-out SQL aggregate without confusing it with a rejected statement or an empty result", () => {
    const a = f.bind("one", [...access], { classes });
    for (let i = 0; i < 64; i++) a.capture({ kind: "response", text: "control" });
    const ask = (sql: string) => a.broker.handle(JSON.stringify({ schema: wire, requestId: uid(), op: "query", params: { sql } }));
    const count = "SELECT count(*) AS n FROM events";
    expect(ask(count)).toMatchObject({ items: [{ n: 64 }] });
    // All rows share the same kind. The allowed four joins require the
    // disposable worker to count 64^5 tuples, well beyond its wall deadline.
    const slow = count + " AS a JOIN events AS b ON a.kind=b.kind JOIN events AS c ON a.kind=c.kind" +
      " JOIN events AS d ON a.kind=d.kind JOIN events AS e ON a.kind=e.kind";
    expect(ask(slow)).toEqual({ schema: wire, error: "BUSY" });
    expect(ask("PRAGMA journal_mode")).toEqual({ schema: wire, error: "QUERY_REJECTED" });
    expect(ask("SELECT missing.kind FROM events")).toEqual({ schema: wire, error: "QUERY_REJECTED" });
    expect(ask(count)).toMatchObject({ items: [{ n: 64 }] });
  });

  it("withholds all SQL rows when the output budget is exceeded", () => {
    const a = f.bind("one", [...access], { classes });
    for (let i = 0; i < 4; i++) a.capture({ kind: "response", text: "control ".repeat(512) });
    const result = a.broker.handle(JSON.stringify({ schema: wire, requestId: uid(),
      op: "query", params: { sql: "SELECT text FROM events" } }));
    expect(result).toEqual({ schema: wire, error: "LIMIT" });
    expect(a.one("query", { sql: "SELECT count(*) AS n FROM events" })).toEqual({ n: 4 });
  });

  it("registers Code Mode per connection, rechecks grants, and refuses a second mutation", async () => {
    const a = f.bind("one", ["read", "body", "report"], { classes: ["report"], destination: "model", host: "codex" });
    const memory = memoryAdapter(a.broker);
    const run = await createCodeModeRuntime({ memory });
    const cold = await createCodeModeRuntime({});
    expect(cold.searchCatalog.operations.memory).toBeUndefined();
    expect(run.searchCatalog.operations.memory.capture).toBeUndefined();
    const result = async (code: string) => JSON.parse((await run.executeTool.handle({ code })).content[0].text);
    expect((await result("async () => { await tb.memory.report({requestId:'one',statement:'observed'}); await tb.memory.report({requestId:'two',statement:'twice'}) }")).error).toMatch(/One mutation/);
    const page = await result("async () => await tb.memory.search({terms:['observed']})");
    expect(page.result.items).toHaveLength(1);
    revoke(f.dir, a.key);
    expect((await result("async () => await tb.memory.sessions()")).error).toBe("UNAUTHENTICATED");
  });
});
