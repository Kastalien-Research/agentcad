import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import test from "node:test";
import { revoke, issue } from "../memory/authority.mjs";
import { decode } from "../memory/primitives.mjs";
import { fixture } from "./memory-fixture.mjs";

const search = (client, term) => client("search", { terms: [term] }).items;
const read = (client, ref, lo, hi, encoding = "text") => client("read", { ref, lo, hi, encoding }).items[0];
const query = (client, sql, bindings = []) => client("query", { sql, bindings }).items;

test("exact byte handles round-trip empty, arbitrary, and boundary-spanning content after restart", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const body = "x".repeat(65535) + "€e\u0301🙂" + String.fromCodePoint(0) + "end";
  const { ref } = actor.capture("span", { text: body });
  f.restart();
  const a = read(actor, ref, 0, 65536, "base64");
  const b = read(actor, ref, 65536, Buffer.byteLength(body), "base64");
  assert.equal(Buffer.concat([Buffer.from(a.data, "base64"), Buffer.from(b.data, "base64")]).toString(), body);
  assert.equal(a.digest, createHash("sha256").update(body).digest("hex"));
  assert.equal(a.next, 65536);
  for (const [lo, hi] of [
    [65536, 65536],
    [65536, 65537],
    [65538, 65539],
    [65539, 65539],
    [65539, 65541],
  ]) {
    assert.throws(() => read(actor, ref, lo, hi), /BYTE_BOUNDARY/);
  }
  assert.equal(read(actor, ref, 65535, 65541).data, "€e\u0301");
  assert.equal(read(actor, ref, 65541, 65541).data, "");
  assert.equal(read(actor, ref, 65541, 65545).data, "🙂");
  assert.throws(() => read(actor, ref, 65541, 65544), /BYTE_BOUNDARY/);
  assert.throws(() => read(actor, ref, 0, 65537, "base64"), /LIMIT/);
  assert.throws(() => read(actor, ref, 3, 2), /INVALID/);
  const empty = actor.capture("zero", { text: "" });
  assert.equal(read(actor, empty.ref).data, "");
  const binary = Buffer.concat([Buffer.from([0xff, 0xfe]), randomBytes(25)]).toString("base64");
  const bytes = actor.capture("raw", { base64: binary });
  assert.equal(read(actor, bytes.ref, 0, 27, "base64").data, binary);
  assert.throws(() => read(actor, bytes.ref), /BYTE_BOUNDARY/);
  assert.throws(() => actor.capture("bad", { base64: "not valid!" }), /INVALID/);
});

test("private records have no project derivatives, ranks, coverage or access", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const reader = f.client({ actor: "other", audience: "project", permissions: ["read"] });
  const first = actor.capture("first", { text: "amber bridge" });
  actor.capture("second", { text: "amber" });
  const before = search(reader, "amber");
  const list = reader("sessions").items;
  const hidden = actor.capture("hidden", { private: true, text: "amber bridge amber bridge secret" });
  const stranger = f.client({ actor: "stranger", session: "s2" });
  stranger.capture("secret", { private: true, text: "private" });
  assert.deepEqual(search(reader, "amber"), before);
  assert.deepEqual(reader("sessions").items, list);
  assert.equal(query(reader, "SELECT count(*) AS total FROM events")[0].total, 2);
  assert.throws(() => read(reader, hidden.ref), /UNAVAILABLE/);
  assert.throws(() => read(reader, first.ref), /UNAVAILABLE/);
  assert.equal(read(reader, first.publication).data, "amber bridge");
  assert.throws(
    () => reader("capture", { kind: "verified", native: "fake", host: "host", session: "s1" }),
    /UNAUTHENTICATED/,
  );
  assert.throws(() => reader("search", { terms: ["amber"], actor: "worker" }), /INVALID/);
  revoke(f.home, reader.lease);
  assert.throws(() => read(reader, first.publication), /UNAUTHENTICATED/);
});

test("receipt keys, explicit gaps and separate host/child identities", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const event = actor.capture("op1", { text: "probe", position: 1 });
  const replay = actor.capture("op1", { text: "probe", position: 1 });
  assert.equal(event.ref, replay.ref);
  assert.equal(event.publication, replay.publication);
  assert.equal(actor("checkReceipt", { key: "op1" }).ref, event.ref);
  assert.throws(() => actor.capture("op1", { text: "edit", position: 1 }), /KEY_REUSED/);
  assert.throws(() => actor.capture("other", { text: "probe", position: 1 }, "op1"), /KEY_REUSED/);
  assert.throws(() => actor.capture("jump", { position: 5 }), /RESYNC/);
  actor.capture("lost", { kind: "gap", position: 2, gap: 3 });
  actor.capture("resume", { position: 5, text: "observed" });
  const child = f.client({ child: "child" });
  const childRecord = child.capture("op1", { text: "other" });
  assert.notEqual(childRecord.session, event.session);
  const sibling = f.client({ host: "claude" });
  const first = sibling("capture", { host: "claude", session: "s1", native: "op1", kind: "session_open" });
  assert.notEqual(first.session, event.session);
  assert.equal(actor("sessions").items.length, 3);
  assert.equal(actor("coverage", { session: event.session }).items[0].coverage, "partial");
  assert.throws(() => actor.capture("wrong", { child: "child" }), /UNAUTHENTICATED/);
  assert.throws(() => actor.capture("wrong", { agentId: "other" }), /INVALID/);
  assert.throws(() => decode('{"op":"a","\\u006fp":"b"}'), /INVALID/);
});

test("withdrawal fences private source and public copy, stale continuations and older backups", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const reader = f.client({ audience: "project", permissions: ["read"] });
  actor("withdraw", { native: "early" });
  assert.throws(() => actor.capture("early", { text: "prohibited" }), /UNAVAILABLE/);
  const a = actor.capture("one", { text: "allowed" });
  actor.capture("two", { text: "allowed" });
  const vault = join(f.home, a.ref.split("/")[4] + ".sqlite");
  const backup = join(f.path, "snapshot");
  copyFileSync(vault, backup);
  const page = reader("search", { terms: ["allowed"], limit: 1 });
  assert.ok(page.next);
  actor("withdraw", { ref: a.ref });
  assert.throws(() => read(reader, a.publication), /UNAVAILABLE/);
  assert.throws(() => reader("search", { terms: ["allowed"], limit: 1, cursor: page.next }), /STALE_VIEW/);
  assert.throws(() => actor.capture("one", { text: "allowed" }, "different"), /UNAVAILABLE/);
  assert.equal(search(reader, "allowed").length, 1);
  copyFileSync(backup, vault);
  f.restart();
  assert.throws(() => read(actor, a.ref), /FENCED/);
  assert.equal(search(reader, "allowed").length, 1);
});

test("expiry, metadata-only body controls and quota do not fabricate evidence", (t) => {
  const f = fixture(t, { policy: { quota: 1024, bodyKinds: ["approved_message"] } });
  const actor = f.client();
  const before = actor.capture("one", { text: "first", ttl: 50 });
  const result = actor.capture("two", { kind: "returned", text: "never saved" });
  const excess = actor.capture("third", { text: "x".repeat(1200) });
  assert.equal(result.fidelity, "withheld");
  assert.equal(excess.fidelity, "quota");
  assert.throws(() => read(actor, result.ref), /UNAVAILABLE/);
  f.advance(50);
  assert.throws(() => read(actor, before.ref), /UNAVAILABLE/);
  assert.equal(search(actor, "first").length, 0);
  assert.equal(actor("sessions").items[0].coverage, "partial");
  for (const name of readdirSync(f.home))
    assert.equal(readFileSync(join(f.home, name)).includes("never saved"), false);
});

test("authorized query uses a disposable SQL database, bound values and a hard rejection boundary", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const saved = actor.capture("one", { text: "literal invoice" });
  const sql =
    "SELECT e.ref,s.actor_ref FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref WHERE e.kind=? ORDER BY e.ordinal LIMIT 25";
  assert.deepEqual(query(actor, sql, ["approved_message"]), [{ ref: saved.ref, actor_ref: "worker" }]);
  for (const bad of [
    "DELETE FROM events",
    "SELECT * FROM sqlite_master",
    "SELECT rowid FROM events",
    "PRAGMA table_info(events)",
    "SELECT * FROM events; DELETE FROM events",
    "SELECT random() FROM events",
    "SELECT * FROM pragma_table_info(?)",
    "SELECT load_extension(?)",
    "WITH RECURSIVE f AS (SELECT * FROM events) SELECT * FROM f",
    "SELECT count(*) OVER () FROM events",
    "SELECT * FROM events CROSS JOIN events",
  ]) {
    assert.throws(() => query(actor, bad), /QUERY_REJECTED/);
  }
  assert.equal(read(actor, saved.ref).data, "literal invoice");
});

test("grounding tracks a failed action, overlap and corrections without multiplying targets", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const pointer = { resource: "k8s/jobs", revision: "edition7", locator: "limit", property: "retries" };
  const paths = ["src/billing/a.ts", "src/billing/b.ts", "ui/menu.ts"];
  const proposal = actor.capture("pre", {
    kind: "proposal",
    action: "change",
    targets: paths,
    grounding: { status: "cited", sources: paths.slice(0, 2).map((target) => ({ ...pointer, target })) },
  });
  actor.capture("dispatched", { kind: "dispatch", action: "change" });
  actor.capture("failed", { kind: "test_result", text: "assertion failed", outcome: "fail", action: "change" });
  const rows = actor("sources", { resource: "k8s/jobs" }).items;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.module_ref.split("@")[0]).sort(), ["api", "billing"]);
  for (const row of rows) {
    assert.equal(row.result, "fail");
    assert.equal(actor("sources", { module: row.module_ref }).items[0].row_ref, row.row_ref);
  }
  assert.throws(() => actor("ground", { action: proposal.action, grounding: { status: "none" } }), /FENCED/);
  actor("ground", {
    action: proposal.action,
    supersedes: proposal.ref,
    grounding: { status: "cited", sources: [{ ...pointer, resource: "manual/retry", target: paths[2] }] },
  });
  assert.equal(actor("sources", { resource: "k8s/jobs" }).items.length, 0);
  assert.match(actor("sources", { resource: "manual/retry" }).items[0].module_ref, /^ui@/);
  assert.equal(query(actor, "SELECT result FROM actions WHERE action_ref=?", [proposal.action])[0].result, "fail");
  const single = actor.capture("open", { kind: "proposal", action: "unreported", targets: paths });
  assert.equal(actor("coverage").items[0].unreported, 1);
  actor("ground", { action: single.action, grounding: { status: "unknown" } });
  assert.equal(actor("coverage").items[0].unreported, 0);
  assert.throws(
    () =>
      actor.capture("invalid", {
        kind: "proposal",
        action: "invalid",
        grounding: { status: "cited", sources: [] },
      }),
    /INVALID/,
  );
});

test("working beliefs can reorder both lanes, then a challenge vetoes dependent guidance permanently", (t) => {
  const f = fixture(t);
  const actor = f.client({ task: "invoice" });
  actor.capture("one", { text: "invoice detected" });
  const evidence = actor.capture("two", { text: "units check" });
  const claim = { subject: "loader", predicate: "rule", value: "decimal" };
  const p = {
    statement: "try the adapter",
    claim,
    falsifier: "check source",
    evidence: [evidence.ref],
    terms: ["units"],
  };
  const first = actor("report", p);
  const second = actor("report", { ...p, evidence: [first.ref] });
  const params = { terms: ["invoice"], strength: "full", catalogVersion: "v1", belief: second.ref };
  const before = actor("suggest", params);
  assert.equal(before.raw[0].snippet, "invoice detected");
  assert.equal(before.evidence[0].ref, evidence.ref);
  assert.equal(before.tools[0].name, "trace");
  assert.equal(actor("state").items[0].status, "working");
  assert.equal(actor("suggest", { ...params, strength: "raw" }).tools[0].name, "invoice");
  assert.equal(actor("suggest", { ...params, tool: "invoice" }).tools[0].name, "invoice");
  actor("challenge", { prior: first.ref, reason: "inconsistent trace", evidence: [], validForMs: 100 });
  assert.throws(() => actor("checkPacket", { packet: before.resource.packet }), /STALE_VIEW/);
  assert.equal(actor("suggest", params).path, "raw_search");
  f.advance(101);
  f.restart();
  const after = actor("state").items;
  assert.deepEqual(
    after.map((item) => item.status),
    ["questioned", "stale"],
  );
  assert.equal(actor("suggest", params).path, "raw_search");
  assert.equal(read(actor, evidence.ref).data, "units check");
});

test("two different witnesses prove a predicate, repeated reports cannot, and contrary evidence never silently revives", (t) => {
  const f = fixture(t);
  const one = f.client({ task: "probe" });
  const two = f.client({ task: "probe", producer: "meter2", originFamily: "other" });
  const fact = { subject: "invoice", predicate: "units", value: "cents" };
  const doc = { kind: "measurement", text: "units measured", fact };
  const a = one.capture("one", doc);
  const b = one.capture("two", doc);
  const c = two.capture("other", doc);
  const p = { statement: "consider cents", claim: fact, falsifier: "inspect conversion", terms: ["cents"] };
  one("report", { ...p, evidence: [a.ref, b.ref] });
  one("report", { ...p, evidence: [a.ref, c.ref] });
  assert.deepEqual(
    one("state").items.map((row) => row.status),
    ["working", "verified"],
  );
  two.capture("reversal", { ...doc, ttl: 50, fact: { ...fact, value: "decimal" } });
  f.advance(100);
  assert.deepEqual(
    one("state").items.map((row) => row.status),
    ["refuted", "refuted"],
  );
});

test("a move or copied marker cannot inherit a grant", (t) => {
  const f = fixture(t);
  const actor = f.client();
  const other = join(f.path, "other");
  mkdirSync(other);
  assert.throws(() => issue(f.home, { ...actor.grant, worktree: other }), /UNAUTHENTICATED/);
  renameSync(f.tree, join(f.path, "moved"));
  mkdirSync(f.tree);
  assert.throws(() => actor("sessions"), /UNAUTHENTICATED/);
});
