import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { fixture } from "./fixture.js";
import { uuid } from "../base.js";
import { parseWire } from "../port.js";
import { FeedImporter } from "../hub.js";

describe("private and shared authorized history", () => {
  it("recovers an interrupted admission and a committed admission whose reply was lost", () => {
    const { a, d, token, read } = fixture();
    a.provision();
    const h = token("A", "host");
    const event = { nonce: "same", position: 1, kind: "returned" as const, text: "invoice receipt" };
    const worker = `
      import {Desk} from "./src/memory/base.ts";
      import {Archive} from "./src/memory/vault.ts";
      import {observed} from "./src/memory/events.ts";
      import {readFileSync} from "node:fs";
      const {token,home,event,when}=JSON.parse(readFileSync(0,"utf8"));
      const a=new Archive(new Desk(home));
      a.access(token,"project",["host"],["capture","publish"],v=>{
        v.append(observed.parse(event),false);
        if (when==="uncommitted") process.exit(31);
      });
      process.exit(32);
    `;
    const exit = (when: string) =>
      spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", worker], {
        input: JSON.stringify({ token: h, home: d.home, event, when }),
      }).status;
    expect(exit("uncommitted")).toBe(31);
    expect(read(h, "sessions").items).toEqual([]);
    expect(exit("committed")).toBe(32);
    const [receipt] = a.append(h, "project", [event]);
    const page = read(h, "search", { terms: ["invoice"] });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ ref: receipt.ref });
  });
  it("runs the executable cooperating host and successor in separate linked checkouts", () => {
    const result = JSON.parse(execFileSync(process.execPath, ["scripts/memory-example.mjs"], { encoding: "utf8" }));
    expect(result).toMatchObject({
      failures: 2,
      passed: 1,
      artifact: "12.50",
      privateHits: 0,
      total: 12,
      worktrees: 2,
      coverage: { state: "partial", missingDeclarations: 1 },
    });
  }, 30000);
  it("has no capture or grant by default and never upgrades a claim into an executor receipt", () => {
    const { a, token, d, read } = fixture([]);
    const reader = token("same", "reader");
    const host = token("same", "host");
    expect(() => a.append(host, "project", [{ kind: "started", nonce: "a" }])).toThrow("UNSUPPORTED");
    d.configure("capture", true);
    expect(() => read(reader, "sessions")).toThrow("UNSUPPORTED");
    expect(() => read("unknown", "sessions")).toThrow("UNAUTHENTICATED");
    expect(() => parseWire('{"requestId":"a","requ\\u0065stId":"b"}')).toThrow();
    expect(() => parseWire('{"x":99999999999999999}')).toThrow();
  });
  it("keeps denial, timeout, negative test and evidence distinct, rejects false origins and conflicting replays", () => {
    const { a, token, read } = fixture();
    a.provision();
    const host = token("sam", "host"),
      reader = token("sam", "reader"),
      exec = token("sam", "executor");
    const proposal = { kind: "proposal" as const, action: "act", call: "x", nonce: "a", position: 1, turn: "turn" };
    const first = a.append(host, "project", [proposal]);
    expect(a.append(host, "project", [proposal])).toEqual(first);
    expect(() => a.append(host, "project", [{ ...proposal, turn: "other" }])).toThrow("KEY_REUSED");
    expect(() => a.append(host, "project", [{ ...proposal, nonce: "b", position: 3 }])).toThrow("RESYNC");
    expect(() =>
      a.append(host, "project", [
        { kind: "gap", nonce: "b", lost: 2 },
        { kind: "test_result", nonce: "e" },
      ]),
    ).toThrow();
    a.append(host, "project", [
      { kind: "timeout", action: "act", nonce: "late", turn: "turn", call: "x", position: 2 },
    ]);
    expect(read(reader, "turns", { session: first[0].session }).items[0]).toMatchObject({ status: "incomplete" });
    a.append(exec, "project", [
      {
        kind: "test_result",
        action: "act",
        nonce: "result",
        turn: "turn",
        position: 3,
        call: "x",
        outcome: "failed",
        text: "negative",
      },
    ]);
    a.append(host, "project", [
      { ...proposal, nonce: "new", action: "y", position: 4, call: "y", grounding: { status: "none" } },
      { kind: "denied", nonce: "denial", action: "y", call: "y", turn: "turn" },
    ]);
    expect(
      read(reader, "query", { sql: "SELECT grounding_status, result FROM actions ORDER BY result" }).items,
    ).toEqual([
      { grounding_status: "none", result: "denied" },
      { grounding_status: "unreported", result: "failed" },
    ]);
    expect(() =>
      a.append(host, "project", [
        {
          kind: "measurement",
          fact: { subject: "x", predicate: "y", value: "z" },
          origin: "me",
          nonce: "forged",
          text: "abc",
        },
      ]),
    ).toThrow("UNAUTHENTICATED");
    expect(() => read(reader, "report", { statement: "forged" })).toThrow("UNSUPPORTED");
    expect(() => read(token("sam", "reporter"), "report", { statement: "ok", provenance: "executor" })).toThrow();
  });
  it("preserves empty bytes, NULs, non UTF-8 and scalar splits across adjacent chunks", () => {
    const { a, token, read } = fixture();
    a.provision();
    const host = token("A", "executor"),
      reader = token("B", "reader");
    const large = "🍏".repeat(16383) + "abc🙂z";
    const binary = Buffer.from([0, 0, 255, 17]);
    const [text, empty, raw] = a.append(host, "project", [
      { kind: "test_result", text: large, nonce: "large" },
      { kind: "effect", text: "", nonce: "empty" },
      { kind: "test_result", base64: binary.toString("base64"), nonce: "binary" },
    ]);
    const get = (ref: string, options = {}) => read(reader, "read", { ref, ...options }).items[0] as any;
    const first = get(text.ref);
    const second = get(text.ref, { lo: 65536 });
    expect(Buffer.concat([first, second].map((x) => Buffer.from(x.bytes, "base64"))).toString()).toEqual(large);
    expect(() => get(text.ref, { encoding: "text" })).toThrow("BYTE_BOUNDARY");
    expect(() => get(text.ref, { hi: 65537 })).toThrow("LIMIT");
    expect(get(empty.ref, { hi: 0 })).toMatchObject({ total: 0, bytes: "" });
    expect(get(raw.ref).bytes).toBe(binary.toString("base64"));
    expect(() => get(raw.ref, { encoding: "text" })).toThrow("BYTE_BOUNDARY");
    expect(() => get(text.ref.replace("/e/", "/e/0"))).toThrow("UNAVAILABLE");
    expect(() => get("https://not-an-evidence-address")).toThrow();
  });
  it("checks both text endpoints against the entire grapheme sequence, including empty spans", () => {
    const { a, token, read } = fixture();
    a.provision();
    const host = token("A", "executor"),
      reader = token("B", "reader");
    const text = "tax ".repeat(16383) + "abc€e\u0301👩‍🔧";
    const [item, binary] = a.append(host, "project", [
      { kind: "test_result", text, nonce: "units" },
      { kind: "test_result", base64: "YWJj", nonce: "raw" },
    ]);
    const get = (lo: number, hi: number, encoding = "text", ref = item.ref) =>
      (read(reader, "read", { ref, lo, hi, encoding }).items[0] as { bytes: string }).bytes;
    for (const [lo, hi] of [
      [65535, 65536],
      [65536, 65538],
      [65536, 65536],
      [65538, 65539],
      [65539, 65541],
      [65539, 65539],
      [65541, 65545],
      [65548, 65552],
    ]) {
      expect(() => get(lo, hi)).toThrow("BYTE_BOUNDARY");
    }
    expect(get(65535, 65538)).toBe("€");
    expect(get(65538, 65541)).toBe("e\u0301");
    expect(get(65541, 65552)).toBe("👩‍🔧");
    expect(get(65538, 65538)).toBe("");
    expect(get(65552, 65552)).toBe("");
    expect(
      Buffer.concat(
        [
          [0, 65536],
          [65536, 65539],
          [65539, 65552],
        ].map(([lo, hi]) => Buffer.from(get(lo, hi, "base64"), "base64")),
      ),
    ).toEqual(Buffer.from(text));
    expect(() => get(0, 3, "text", binary.ref)).toThrow("BYTE_BOUNDARY");
    expect(get(0, 3, "base64", binary.ref)).toBe("YWJj");
  });
  it("withholds unsafe and unsupported bodies before chunking, indexing, or durable storage", () => {
    const { a, token, read, d } = fixture();
    const vid = a.provision();
    const host = token("A", "host");
    const bad = [
      "🍏".repeat(16383) + "secret=leakvalue",
      '{"nested":{"unknown":"leakvalue"}}',
      "Decision Wiki D-0001 leakvalue",
      "https://private?key=leakvalue",
      "%73%65%63%72%65%74 leakvalue",
      "Bearer leakvalue",
    ];
    const receipts = a.append(
      host,
      "project",
      bad.map((text) => ({ kind: "returned" as const, nonce: uuid(), text })),
    );
    expect(receipts.every((x) => x.bytes === null && x.digest === null && x.fidelity === "withheld")).toBe(true);
    expect(read(host, "search", { terms: ["leakvalue"] }).items).toHaveLength(0);
    expect(readFileSync(join(d.home, vid + ".sqlite")).includes(Buffer.from("leakvalue"))).toBe(false);
    expect(() => read(host, "read", { ref: receipts[0].ref })).toThrow("UNAVAILABLE");
  });
  it("uses the original byte range of the first true FTS match and whole graphemes at both ends", () => {
    const { a, token, read } = fixture();
    a.provision();
    const h = token("A", "host");
    const prefix = "erroring " + "🌄 市 İ ".repeat(283);
    // U+0600 shares a grapheme with the first letter, but FTS5 starts at the E.
    for (const expected of ["ERROR", "ÉrRoR", "e\u0301rror", "\u0600ERROR"]) {
      const target = prefix + expected + " " + "z ".repeat(Math.floor((254 - Buffer.byteLength(expected)) / 2));
      const text = target + "e\u0301👩‍🔧";
      const [row] = a.append(h, "project", [{ kind: "returned", nonce: uuid(), text }]);
      const hits = read(h, "search", { terms: ["missing", "error"] }).items as {
        ref: string;
        range: [number, number];
        text: string;
      }[];
      const hit = hits.find((hit) => hit.ref === row.ref)!;
      const [lo, hi] = hit.range;
      expect(lo).toBe(Buffer.byteLength(prefix));
      expect(hi - lo).toBeLessThanOrEqual(256);
      expect(hit.text).toContain(expected);
      expect(hit.text).toBe(Buffer.from(text).subarray(lo, hi).toString());
      expect(read(h, "read", { ref: row.ref, lo, hi, encoding: "text" }).items[0]).toMatchObject({ bytes: hit.text });
    }
    const [short] = a.append(h, "project", [{ kind: "returned", nonce: uuid(), text: "small ERROR here" }]);
    expect(read(h, "search", { terms: ["error"] }).items).toContainEqual(
      expect.objectContaining({ ref: short.ref, text: "small ERROR here", range: [0, 16] }),
    );
    expect(read(h, "search", { terms: ["erro"] }).items).toEqual([]);
  });

  it("omits a match too large to show as one grapheme without losing the evidence handle", () => {
    const { a, token, read } = fixture();
    a.provision();
    const h = token("A", "host");
    const text = "e" + "\u0301".repeat(130);
    const [row] = a.append(h, "project", [{ kind: "returned", nonce: uuid(), text }]);
    const result = read(h, "search", { terms: ["e"] });
    expect(result.items[0]).toMatchObject({ ref: row.ref, range: null, text: null });
    expect(read(h, "read", { ref: row.ref, encoding: "text" }).items[0]).toMatchObject({ bytes: text });
  });

  it("does not renew the original one-minute deadline when paging a frozen search", () => {
    const { a, token, read, tick } = fixture();
    a.provision();
    const h = token("A", "host");
    a.append(
      h,
      "project",
      Array.from({ length: 4 }, () => ({ kind: "returned" as const, nonce: uuid(), text: "invoice" })),
    );
    const page = (cursor?: string) => read(h, "search", { terms: ["invoice"], limit: 1, cursor });
    const first = page();
    tick(59000);
    const second = page(first.next);
    expect(second.next).toBeDefined();
    expect(second.asOf).toBe(first.asOf);
    tick(1000);
    expect(() => page(second.next)).toThrow("STALE_VIEW");
    expect(page().next).toBeDefined();
  });

  it("never ranks private documents or exposes their cursor, count, gap, claim or grant changes", () => {
    const { a, token, read, d } = fixture();
    a.provision();
    a.provision("A");
    const h = token("A", "host"),
      r = token("B", "reader");
    a.append(h, "project", [
      { kind: "returned", text: "invoice cents", nonce: "first" },
      { kind: "returned", text: "invoice billing", nonce: "second" },
    ]);
    const publicPage = () => read(r, "search", { terms: ["invoice", "cents"] }, "project", "q");
    const before = publicPage();
    const first = read(r, "search", { terms: ["invoice"], limit: 1 });
    const privateHits = a.append(
      h,
      "private",
      Array.from({ length: 100 }, (_, i) => ({
        kind: "returned",
        nonce: "private" + i,
        text: "invoice cents inaccessible",
      })),
    );
    a.append(h, "private", [{ kind: "gap", lost: 2, nonce: "gap" }]);
    expect(publicPage()).toEqual(before);
    expect(() => read(r, "read", { ref: privateHits[0].ref })).toThrow("UNAVAILABLE");
    expect(read(r, "search", { terms: ["invoice"], limit: 1, cursor: first.next }).items).toHaveLength(1);
    expect(() => read(r, "search", { terms: ["other"], limit: 1, cursor: first.next })).toThrow("STALE_VIEW");
    d.revoke(r);
    expect(() => publicPage()).toThrow("UNAUTHENTICATED");
  });
  it("publishes a fresh exact handle, erases all aliases and refuses an older archive with a current authority", () => {
    const { a, d, token, read, temp } = fixture();
    a.provision();
    const own = a.provision("A");
    const h = token("A", "host"),
      r = token("B", "reader");
    const e = { kind: "returned" as const, nonce: "p", text: "invoice subtotal" };
    const [original] = a.append(h, "private", [e]);
    const shared = a.publish(h, "release", original.ref);
    expect(a.publish(h, "release", original.ref)).toEqual(shared);
    expect(shared.ref).not.toEqual(original.ref);
    expect(read(r, "read", { ref: shared.ref, encoding: "text" }).items[0]).toMatchObject({ bytes: e.text });
    const file = join(d.home, own + ".sqlite"),
      old = join(temp, "backup");
    copyFileSync(file, old);
    d.configure("capture", false);
    a.purge(original.ref, "A");
    d.configure("capture", true);
    expect(() => read(r, "read", { ref: shared.ref })).toThrow("UNAVAILABLE");
    expect(() => a.append(h, "private", [e])).toThrow("UNAVAILABLE");
    copyFileSync(old, file);
    expect(() => read(h, "read", { ref: original.ref }, "private")).toThrow("FENCED");
  });
  it("restricts SQL to the projected schema and bounded prepared joins", () => {
    const { a, token, read } = fixture();
    a.provision();
    const h = token("A", "host"),
      r = token("B", "reader");
    a.append(h, "project", [{ kind: "started", nonce: "a" }]);
    const q = (sql: string, bindings: unknown[] = []) => read(r, "query", { sql, bindings });
    expect(
      q(
        "SELECT e.kind, s.host FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 25",
        ["started"],
      ).items,
    ).toEqual([{ kind: "started", host: "cooperating" }]);
    for (const input of [
      "SELECT * FROM sqlite_master",
      "SELECT rowid FROM events",
      "select text from events; attach 'file'",
      "SELECT abs(ref) FROM events",
      "SELECT ref FROM events JOIN events ON ref=ref",
      "PRAGMA table_list",
      "SELECT kind FROM events ORDER BY random()",
      "SELECT kind FROM events LIMIT 51",
      "SELECT title FROM docs",
      "WITH RECURSIVE abc AS (SELECT 1) SELECT 1 FROM x",
      "SELECT readfile(?) FROM events",
      "SELECT text FROM events -- hello",
    ]) {
      expect(() => q(input)).toThrow("QUERY_REJECTED");
    }
    expect(q("SELECT kind FROM events WHERE kind=?", ["' OR 1=1"])).toMatchObject({ items: [] });
  });
  it("withdraws by native identity and fences old results even after a destination-only purge", () => {
    const { a, d, token, read } = fixture();
    a.provision();
    a.provision("A");
    const h = token("A", "host"),
      r = token("B", "reader");
    const sid = d.auth(h, ["host"]).sid;
    for (const n of ["first", "second"]) {
      const event = { nonce: n, native: n, kind: "returned" as const, text: "archive invoice" };
      const [e] = a.append(h, "private", [event]);
      const dest = a.publish(h, "release-" + n, e.ref);
      if (n === "first") a.purge(dest.ref);
      expect(a.denyNative(sid, n, "A")).toEqual({ withdrawn: 1 });
      expect(a.denyNative(sid, n, "A")).toEqual({ withdrawn: 0 });
      expect(() => read(r, "read", { ref: dest.ref })).toThrow("UNAVAILABLE");
      expect(() => a.append(h, "private", [event])).toThrow("UNAVAILABLE");
      expect(() => a.publish(h, "release-" + n, e.ref)).toThrow("UNAVAILABLE");
    }
  });
  it("expires content on reads and suppresses intake before first admission", () => {
    const { a, d, token, read, tick } = fixture(undefined, 100);
    a.provision();
    const h = token("A", "host");
    const b = d.auth(h, ["host"]);
    a.denyNative(b.sid, "hidden");
    expect(() => a.append(h, "project", [{ kind: "returned", nonce: "x", native: "hidden", text: "ignored" }])).toThrow(
      "UNAVAILABLE",
    );
    const [e] = a.append(h, "project", [{ kind: "returned", nonce: "new", text: "invoice" }]);
    tick(101);
    expect(() => read(h, "read", { ref: e.ref })).toThrow("UNAVAILABLE");
    tick(-100); // failed read committed expiry even if the clock regresses
    expect(read(h, "search", { terms: ["invoice"] }).items).toEqual([]);
    expect(() => read(h, "read", { ref: e.ref })).toThrow("UNAVAILABLE");
  });
  it("imports a public membership-checked feed by sequence, atomically fences holes, duplicates and late writers", async () => {
    const { a, token, read } = fixture();
    a.provision();
    const t = token("operator", "importer");
    let page: number[] = [59, 60];
    const feed = new FeedImporter(
      a,
      async (method, params) => {
        expect(method).toBe("readWorkspaceEvents");
        expect(params.agentId).toBe("operator");
        return {
          coordination: { backend: "celld", revision: 0 },
          events: page.map((sequence) => ({
            eventId: "ev-" + sequence,
            sequence,
            type: "message_posted",
            aggregateRevision: 1,
            data: { content: "not imported" },
          })),
        };
      },
      "project",
    );
    const lease = feed.claim(t, "ws", "epoch1", 58);
    expect(await feed.pull(t, lease, 60)).toEqual({ after: 60, bound: "at supplied head" });
    expect((await feed.pull(t, lease)).after).toBe(60);
    page = [61, 63];
    await expect(feed.pull(t, lease)).rejects.toThrow("RESYNC");
    page = [];
    expect((await feed.pull(t, lease)).after).toBe(60);
    const next = feed.claim(t, "ws", "epoch1", 58);
    await expect(feed.pull(t, lease)).rejects.toThrow("FENCED");
    await expect(feed.pull(t, next, 55)).rejects.toThrow("RESYNC");
    expect(read(t, "query", { sql: "SELECT count(*) AS n FROM events" }).items).toEqual([{ n: 2 }]);
  });
});
