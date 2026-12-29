import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync, readdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { configure, hash, revoke, uid } from "../authority.js";
import { capture, publish, purge, withdraw } from "../intake.js";
import { decode } from "../wire.js";
import { world } from "./fixture.js";

const shared = {
  capture: true,
  bodies: true,
  release: true,
  projectReads: true,
  sql: true,
  standing: [
    "start",
    "proposal",
    "dispatch",
    "timeout",
    "denied",
    "error",
    "test_result",
    "result",
    "close",
    "gap",
    "reset",
  ],
};
describe("project history", () => {
  it("starts dark, refuses forged context and checks the current grant even on retry", () => {
    const w = world();
    const writer = w.grant("alice", ["capture"]);
    expect(() => w.put(writer.file, { text: "never saved" })).toThrow("UNSUPPORTED");
    expect(() => w.call(writer.file, "sessions")).toThrow("UNSUPPORTED");
    configure(w.admin, { capture: true });
    expect(() => w.put(writer.file, { kind: "test_result", text: "success" })).toThrow("UNAUTHORIZED");
    const key = uid();
    const a = w.put(writer.file, { text: "omitted" }, key);
    expect(w.put(writer.file, { text: "omitted" }, key)).toEqual(a);
    const r = w.grant("alice", ["read"]).file;
    expect(() => w.call(r, "read", { ref: a.local.ref })).toThrow("UNAVAILABLE");
    expect(() => w.call(r, "sessions", { actorId: "alice" })).toThrow("INVALID");
    revoke(w.admin, writer.identity);
    expect(() => w.put(writer.file, { text: "omitted" }, key)).toThrow("UNAUTHENTICATED");
    expect(() => decode(Buffer.from('{"op":"x","\\u006fp":"y"}'))).toThrow("INVALID");
    expect(() => decode(Buffer.from('{"n":9007199254740993}'))).toThrow("INVALID");
  });

  it("recovers a departed unassigned worker without a handoff and isolates personal activity before inference", () => {
    const w = world(shared);
    const writer = w.grant("alice", ["capture", "share", "executor"], { session: "native" }).file;
    const reader = w.grant("bob", ["project", "read"], { host: "claude", session: "native" }).file;
    const privateReader = w.grant("alice", ["read"]).file;
    const child = w.grant("alice", ["capture", "share"], { session: "native", child: "probe" }).file;
    w.put(writer, { kind: "start" });
    w.put(child, { kind: "start" });
    const records = [
      "invoice drift on whole units",
      "invoice drift on tenths",
      "invoice scale verified in cents",
    ].map((text, i) => {
      const ids = { turn: "turn", call: "call-" + i, action: "act-" + i };
      w.put(writer, { kind: "proposal", ...ids });
      w.put(writer, { kind: "dispatch", ...ids });
      return w.put(writer, { kind: "test_result", text, ...ids, outcome: i === 2 ? "passed" : "failed" });
    });
    w.put(writer, { kind: "proposal", turn: "turn", action: "timed-out" });
    w.put(writer, { kind: "timeout", turn: "turn", action: "timed-out" });
    w.put(writer, { kind: "close" });
    const audience = "project";
    const list = w.items(reader, "sessions", { audience });
    expect(list).toHaveLength(2);
    const session = list.find((s) => !s.child).session_ref;
    expect(list.find((s) => s.child).coverage).toBe("open");
    const p = { audience, terms: ["invoice"] };
    const before = w.items(reader, "search", p);
    expect(before).toHaveLength(3);
    const privateRef = w.put(writer, { text: "invoice private observations" }).local.ref;
    expect(w.items(reader, "search", p)).toEqual(before);
    expect(() => w.call(reader, "read", { audience, ref: privateRef })).toThrow("UNAVAILABLE");
    expect(() => w.call(reader, "read", { ref: privateRef })).toThrow("UNAVAILABLE");
    expect(w.items(privateReader, "read", { ref: privateRef, encoding: "text" })[0].content).toContain(
      "private",
    );
    expect(
      w.items(reader, "turns", { session, audience, verbatim: true }).find((v) => v.turn_ref === "turn")
        .status,
    ).toBe("incomplete");
    expect(w.items(reader, "coverage", { audience })).toHaveLength(2);
    expect(w.call(reader, "coverage", { audience }).coverage).toMatchObject({
      missingResults: 1,
      unreported: 4,
    });
    expect(
      w.items(reader, "query", {
        audience,
        sql: "SELECT result, count(*) AS n FROM actions GROUP BY result ORDER BY result",
      }),
    ).toEqual([
      { result: "failed", n: 2 },
      { result: "passed", n: 1 },
      { result: "unknown", n: 1 },
    ]);
    const rows = w.items(reader, "query", {
      audience,
      sql: "SELECT e.ref, e.kind, s.actor_ref FROM events AS e JOIN sessions AS s ON s.session_ref = e.session_ref WHERE e.kind = ? ORDER BY e.ordinal LIMIT 25",
      bindings: ["test_result"],
    });
    expect(rows.map((row) => row.ref)).toEqual(records.map((e) => e.project!.ref));
    expect(rows.every((row) => row.actor_ref === "alice")).toBe(true);
    expect(w.items(reader, "investigate", p)[0].work[0].citations).toHaveLength(3);
  });

  it("reads bounded exact bytes including empty, binary, split Unicode and long results", () => {
    const w = world({ ...shared, binary: true });
    const file = w.grant("reader", ["capture", "read"]).file;
    const text = "z".repeat(65534) + "e\u0301🎠";
    const ref = w.put(file, { text }).local.ref;
    const read = (p: object) => w.items(file, "read", { ref, ...p })[0];
    const start = read({});
    expect(start.nextByte).toBe(65536);
    const end = read({ lo: 65536 });
    expect(Buffer.concat([Buffer.from(start.content, "base64"), Buffer.from(end.content, "base64")])).toEqual(
      Buffer.from(text),
    );
    expect(start.digest).toBe(hash(text));
    expect(() => read({ hi: 65535, encoding: "text" })).toThrow("BYTE_BOUNDARY");
    expect(() => read({ lo: 65538, encoding: "text" })).toThrow("BYTE_BOUNDARY");
    expect(() => read({ hi: 65537 })).toThrow("LIMIT");
    expect(read({ hi: 0, encoding: "text" }).content).toBe("");
    expect(read({ ref: w.put(file, { text: "" }).local.ref }).digest).toBe(hash(""));
    const binary = Buffer.from([0, 128, 255, 1, 2, 0]).toString("base64");
    const bytes = w.put(file, { base64: binary }).local.ref;
    expect(read({ ref: bytes }).content).toEqual(binary);
    expect(() => read({ ref: bytes, encoding: "text" })).toThrow("BYTE_BOUNDARY");
  });

  it("keeps one frozen cursor, invalidates it on revocation, and refuses unsafe SQL", () => {
    const w = world(shared);
    const reader = w.grant("alice", ["capture", "read"]).file;
    for (let i = 0; i < 3; i++) w.put(reader, { text: "symptom hit " + i });
    const p = { terms: ["symptom"], limit: 1 };
    const page = w.call(reader, "search", p);
    const selection = w.call(reader, "select", {});
    w.put(reader, { text: "symptom hit four" });
    expect(
      w.items(reader, "query", { sql: "SELECT count(*) AS n FROM events", selection: selection.selection }),
    ).toEqual([{ n: 3 }]);
    expect(() => w.call(reader, "search", { ...p, terms: ["different"] }, uid(), page.next)).toThrow(
      "STALE_VIEW",
    );
    const second = w.call(reader, "search", p, uid(), page.next);
    expect(second.items[0]).not.toEqual(page.items[0]);
    expect(() => w.call(reader, "search", p, uid(), page.next)).toThrow("STALE_VIEW");
    configure(w.admin, { tools: true });
    expect(() => w.call(reader, "search", p, uid(), second.next)).toThrow("STALE_VIEW");
    for (const sql of [
      "DELETE FROM events",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM events; DROP TABLE events",
      "WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x",
      "SELECT randomblob(1234) FROM events",
      "PRAGMA table_info(events)",
      "SELECT ref FROM events WHERE kind = 'proposal'",
      "SELECT * FROM events LIMIT 100",
    ])
      expect(() => w.call(reader, "query", { sql })).toThrow("QUERY_REJECTED");
  });

  it("refuses a split scalar even at an empty range and keeps graphemes intact across a 64 KiB edge", () => {
    const w = world(shared);
    const file = w.grant("reader", ["capture", "read"]).file;
    const text = "x".repeat(65535) + "€e\u0301🧭";
    const ref = w.put(file, { text }).local.ref;
    const read = (lo: number, hi?: number, encoding = "text") =>
      w.items(file, "read", { ref, lo, hi, encoding })[0];
    const first = read(0, undefined, "base64");
    const second = read(first.nextByte, undefined, "base64");
    expect(first.nextByte).toBe(65536);
    expect(Buffer.concat([first, second].map((row) => Buffer.from(row.content, "base64")))).toEqual(
      Buffer.from(text),
    );
    for (const [lo, hi] of [
      [0, 65536],
      [65536, 65536],
      [65537, 65538],
      [65538, 65539],
      [65539, 65541],
      [65541, 65543],
    ]) {
      expect(() => read(lo, hi)).toThrow("BYTE_BOUNDARY");
    }
    expect(read(65535, 65538).content).toBe("€");
    expect(read(65538, 65538).content).toBe("");
    expect(read(65538, 65541).content).toBe("e\u0301");
    expect(read(65541, 65545).content).toBe("🧭");
  });

  it("fences intake conflicts, redacts before storage and prevents resurrection after restore", () => {
    const w = world(shared);
    const f = w.grant("alice", ["capture", "share", "read"]).file;
    const e = { text: "classified test", native: "event", position: 1 };
    const receipt = w.put(f, e, "key");
    expect(w.put(f, e, "key")).toEqual(receipt);
    expect(() => w.put(f, { ...e, text: "altered" }, "key")).toThrow("KEY_REUSED");
    expect(() => w.put(f, { text: "gap", position: 3 })).toThrow("RESYNC");
    const secret = "SPLIT_SECRET_VALUE";
    const withheld = w.put(f, { text: "a".repeat(65531) + "password=" + secret });
    expect(() => w.call(f, "read", { ref: withheld.local.ref })).toThrow("UNAVAILABLE");
    const file = join(w.dir, receipt.local.ref.split("/")[4] + ".sqlite");
    expect(readFileSync(file).includes(secret)).toBe(false);
    const backup = join(w.temp, "backup");
    copyFileSync(file, backup);
    withdraw(f, e.native, "observation");
    expect(() => w.put(f, e, "another-key")).toThrow("UNAVAILABLE");
    expect(() => w.call(f, "read", { ref: receipt.local.ref })).toThrow("UNAVAILABLE");
    copyFileSync(backup, file);
    expect(() => w.call(f, "read", { ref: receipt.local.ref })).toThrow("FENCED");
  });

  it("separates explicit release from capture, applies expiry on read, and rejects stale copies", () => {
    const w = world({ ...shared, retentionMs: 200 });
    const a = w.grant("alice", ["capture", "read", "share"]).file;
    const b = w.grant("bob", ["read", "project"]).file;
    const obs = w.put(a, { text: "distinct local finding" });
    expect(w.items(b, "search", { audience: "project", terms: ["distinct"] })).toEqual([]);
    const published = publish(a, obs.local.ref, "publish", w.clock);
    expect(published.ref).not.toEqual(obs.local.ref);
    const read = () => w.items(b, "read", { audience: "project", ref: published.ref, encoding: "text" });
    expect(read()[0].content).toBe("distinct local finding");
    w.advance(201);
    expect(read).toThrow("UNAVAILABLE");
    expect(() => publish(a, obs.local.ref, "publish", w.clock)).toThrow("UNAVAILABLE");
  });

  it("enforces allowed classes at ingestion and access, including derivatives and owner cleanup while disabled", () => {
    const w = world({ ...shared, binary: true });
    const a = w.grant("alice", ["capture", "report", "read"]).file;
    const first = w.put(a, { kind: "prompt", text: "private query" }).local;
    expect(() => w.call(a, "read", first)).toThrow("UNAVAILABLE");
    const observation = w.put(a, { text: "recorded sample" }).local;
    const binary = w.put(a, { base64: Buffer.from([0, 1, 128]).toString("base64") }).local;
    const derived = w.items(a, "report", {
      kind: "report",
      text: "derived sample",
      evidence: [observation],
    })[0];
    expect(w.items(a, "search", { terms: ["sample"] })).toHaveLength(2);
    configure(w.admin, { binary: false });
    expect(() => w.call(a, "read", binary)).toThrow("UNAVAILABLE");
    configure(w.admin, { bodyKinds: ["reported"] });
    expect(() => w.call(a, "read", observation)).toThrow("UNAVAILABLE");
    expect(() => w.call(a, "read", derived)).toThrow("UNAVAILABLE");
    expect(w.items(a, "search", { terms: ["sample"] })).toHaveLength(0);
    configure(w.admin, { capture: false, bodies: false });
    purge(w.admin, "personal", observation.ref, "alice");
    configure(w.admin, { bodies: true, bodyKinds: ["reported", "observation"] });
    expect(w.items(a, "search", { terms: ["sample"] })).toHaveLength(0);
  });

  it("keeps explicit, uncertain, absent, corrected and target-specific sources distinct", () => {
    const w = world({ ...shared, state: true });
    const a = w.grant("writer", ["read", "report", "capture", "executor"], { task: "test" }).file;
    const targets = ["src/a.ts", "src/b.ts", "other/z.ts"];
    const source = { resource: "jobs/retries", property: "limit", revision: "r7" };
    const e = capture(
      a,
      {
        kind: "proposal",
        native: "p",
        action: "a1",
        targets,
        grounding: { status: "cited", sources: targets.slice(0, 2).map((target) => ({ ...source, target })) },
      },
      "p",
      (paths) => ({
        mapping: "map7",
        targets: paths.map((path) => ({
          path,
          modules: path.startsWith("src/") ? ["core", "api"] : ["other"],
        })),
      }),
      w.clock,
    );
    w.put(a, { kind: "test_result", text: "failed", action: "a1", outcome: "failed" });
    const forward = w.items(a, "sources", { module: "core@map7" });
    expect(forward).toHaveLength(1);
    expect(forward[0].result).toBe("failed");
    const reverse = w.items(a, "sources", { resource: source.resource });
    expect(reverse).toHaveLength(2);
    expect(reverse.map((r) => r.module_ref).sort()).toEqual(["api@map7", "core@map7"]);
    const q = { resource: source.resource };
    expect(
      w.items(a, "query", {
        sql: "SELECT module_ref, result FROM action_sources WHERE resource_ref = ? AND relation = ? ORDER BY module_ref",
        bindings: [q.resource, "cited"],
      }),
    ).toHaveLength(2);
    const corrected = w.items(a, "ground", {
      action: e.local.ref,
      supersedes: e.local.ref,
      grounding: { status: "unknown" },
    })[0];
    expect(w.items(a, "sources", q)).toEqual([]);
    expect(() =>
      w.items(a, "ground", { action: e.local.ref, supersedes: e.local.ref, grounding: { status: "none" } }),
    ).toThrow("FENCED");
    w.items(a, "ground", { action: e.local.ref, supersedes: corrected.ref, grounding: { status: "none" } });
    expect(w.items(a, "query", { sql: "SELECT grounding_status,result FROM actions" })).toEqual([
      { grounding_status: "none", result: "failed" },
    ]);
  });
});
