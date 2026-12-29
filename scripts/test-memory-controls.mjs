import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setFeatures, revoke } from "../memory/authority.mjs";
import { fixture } from "./memory-fixture.mjs";
import { importOne } from "../memory/journal.mjs";
import { recover } from "../memory/recovery.mjs";
import { copyFileSync } from "node:fs";

test("an owner can stop and resume enrollment subsets, but a revoked grant never returns", (t) => {
  const f = fixture(t);
  const a = f.client();
  const r = f.client({ actor: "reader", audience: "project", permissions: ["read"] });
  const x = a.capture("x", { text: "first approved" });
  a.capture("y", { text: "second approved" });
  const params = { terms: ["approved"], limit: 1 };
  const first = r("search", params);
  revoke(f.home, f.client({ actor: "other" }).lease);
  assert.equal(r("search", { ...params, cursor: first.next }).items.length, 1);
  const page = r("search", params);
  assert.throws(() => setFeatures(f.home, { expected: 1, features: ["coordination"] }), /UNSUPPORTED/);
  setFeatures(f.home, { expected: 1, features: [] });
  assert.throws(() => a.capture("q", { text: "stopped" }), /UNSUPPORTED/);
  assert.throws(() => r("read", { ref: x.publication }), /UNSUPPORTED/);
  assert.throws(() => setFeatures(f.home, { expected: 1, features: [] }), /FENCED/);
  a("withdraw", { ref: x.ref });
  setFeatures(f.home, { expected: 2, features: ["capture", "bodies", "sharing", "history"] });
  assert.throws(() => r("search", { ...params, cursor: page.next }), /STALE_VIEW/);
  assert.throws(() => r("read", { ref: x.publication }), /UNAVAILABLE/);
  assert.throws(() => r("describe"), /UNSUPPORTED/);
  assert.equal(r("search", params).items.length, 1);
  revoke(f.home, r.lease);
  f.restart();
  assert.throws(() => r("search", params), /UNAUTHENTICATED/);
});

test("manual release requires the opted-in stream, preserves scope and withdraws transitively", (t) => {
  const f = fixture(t, { policy: { sharedKinds: [], manualKinds: ["approved_message"] } });
  const a = f.client();
  const release = f.client({ permissions: ["share"] });
  const r = f.client({ actor: "reader", audience: "project", permissions: ["read"] });
  const before = a.capture("first", { text: "evidence supplied" });
  const later = a.capture("second", {
    text: "evidence interpretation",
    edges: [{ relation: "derived_from", target: before.ref }],
  });
  const publish = (who) => who("releaseEvidence", { ref: before.ref });
  assert.equal(r("search", { terms: ["evidence"] }).items.length, 0);
  assert.throws(() => publish(a), /UNAUTHENTICATED/);
  for (const change of [{ tree: "elsewhere" }, { session: "other" }, { producer: "other" }, { actor: "other" }]) {
    assert.throws(() => publish(f.client({ ...change, permissions: ["share"] })), /UNAVAILABLE/);
  }
  assert.throws(() => release("releaseEvidence", { ref: later.ref }), /INCOMPLETE/);
  const alias = publish(release);
  assert.notEqual(alias.ref, before.ref);
  assert.equal(publish(release).replayed, true);
  const copy = release("releaseEvidence", { ref: later.ref });
  assert.equal(r("neighbors", { ref: copy.ref }).items[0].target, alias.ref);
  assert.equal(r("read", { ref: alias.ref, encoding: "text" }).items[0].data, "evidence supplied");
  a("withdraw", { ref: before.ref });
  f.restart();
  assert.throws(() => r("read", { ref: copy.ref }), /UNAVAILABLE/);
  assert.throws(() => publish(release), /UNAVAILABLE/);
});

test("an independent parser can rebuild a damaged index but cannot certify damaged evidence", (t) => {
  const f = fixture(t);
  const a = f.client();
  const repair = f.client({ permissions: ["repair"] });
  const row = a.capture("fact", { text: "crystal example" });
  const file = join(f.home, row.ref.split("/")[4] + ".sqlite");
  function corrupt(sql) {
    const db = new DatabaseSync(file);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  corrupt("DROP TABLE search");
  assert.throws(() => a("rebuild"), /UNAUTHENTICATED/);
  assert.equal(a("read", { ref: row.ref, encoding: "text" }).items[0].data, "crystal example");
  assert.equal(repair("rebuild").text, 1);
  assert.equal(a("search", { terms: ["crystal"] }).items[0].ref, row.ref);
  corrupt("UPDATE chunks SET body=X'4142'");
  assert.throws(() => repair("rebuild"), /UNAVAILABLE/);
  assert.throws(() => a("read", { ref: row.ref }), /UNAVAILABLE/);
  assert.throws(() => a("query", { sql: "SELECT text FROM events" }), /UNAVAILABLE/);
});

test("journal intake advances atomically across holes, replay, lease changes and restart", async (t) => {
  const f = fixture(t, { policy: { features: ["capture", "history", "hubImport"] } });
  const grant = {
    actor: "importer",
    host: "hub",
    session: "journal",
    workspace: "ws",
    hubId: "importer",
    producer: "journal",
    issuer: "localhost",
    hubURL: "http://127.0.0.1:1/mcp/modern",
    startAfter: 58,
    permissions: ["read", "capture", "import"],
  };
  const importer = f.client(grant);
  const other = f.client(grant);
  const begin = { startAfter: 58, head: 58, fence: 0 };
  assert.throws(() => importer("beginImport", { ...begin, startAfter: 50 }), /FENCED/);
  assert.throws(() => importer("beginImport", { ...begin, head: 60 }), /UNSUPPORTED/);
  const start = importer("beginImport", begin);
  const events = await importOne(
    async (method, params) => {
      assert.equal(method, "readWorkspaceEvents");
      assert.equal(params.agentId, grant.hubId);
      assert.equal(params.after, 58);
      return {
        events: [59, 60].map((sequence) => ({
          sequence,
          eventId: "evt" + sequence,
          type: "posted",
          secret: "omitted",
        })),
      };
    },
    start,
    58,
  );
  assert.ok(!JSON.stringify(events).includes("omitted"));
  const page = { fence: start.fence, after: 58, events, head: 60 };
  assert.throws(() => other("importPage", page), /FENCED/);
  assert.throws(() => importer("importPage", { ...page, events: [] }), /INCOMPLETE/);
  assert.throws(() => importer("importPage", { ...page, events: [events[0], events[0]] }), /INCOMPLETE/);
  assert.equal(importer("sessions").items.length, 0);
  assert.equal(importer("importPage", page).after, 60);
  f.restart();
  assert.equal(importer("importPage", page).after, 60);
  assert.throws(
    () => importer("importPage", { ...page, events: [{ ...events[0], type: "changed" }] }),
    /KEY_REUSED/,
  );
  const resume = { startAfter: 60, head: 60, fence: 1 };
  assert.throws(() => f.client({ ...grant, epoch: "replacement" })("beginImport", resume), /FENCED/);
  assert.equal(other("beginImport", resume).fence, 2);
  assert.throws(() => importer("importPage", page), /FENCED/);
  const session = other("sessions").items[0].session;
  const rows = other("turns", { session }).items.flatMap((turn) => turn.events);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((e) => e.proof === "journal" && e.fidelity === "metadata"));
});

test("offline recovery rejects older data, fences old credentials and addresses, and preserves current links", (t) => {
  const f = fixture(t);
  const a = f.client();
  const reader = () => f.client({ actor: "successor", audience: "project", permissions: ["read"] });
  const b = reader();
  const row = a.capture("seed", { text: "seed" });
  const file = join(f.home, row.ref.split("/")[4] + ".sqlite");
  const old = join(f.path, "old");
  const current = join(f.path, "current");
  copyFileSync(file, old);
  const next = a.capture("dependent", {
    text: "dependent",
    edges: [{ relation: "derived_from", target: row.ref }],
  });
  copyFileSync(file, current);
  const options = { expected: 1, confirm: "retire-grants" };
  copyFileSync(old, file);
  assert.throws(() => recover(f.home, options, f.clock()), /FENCED/);
  copyFileSync(current, file);
  assert.equal(b("read", { ref: next.publication }).items[0].total, 9);
  assert.equal(recover(f.home, options, f.clock()).vaults, 2);
  assert.throws(() => a("sessions"), /UNAUTHENTICATED/);
  assert.throws(() => b("sessions"), /UNAUTHENTICATED/);
  f.restart();
  const successor = reader();
  assert.throws(() => successor("read", { ref: next.publication }), /UNAVAILABLE/);
  const fresh = successor("search", { terms: ["dependent"] }).items[0].ref;
  assert.notEqual(fresh, next.publication);
  const link = successor("neighbors", { ref: fresh }).items[0];
  assert.equal(successor("read", { ref: link.target, encoding: "text" }).items[0].data, "seed");
  f.client()("withdraw", { native: "seed" });
  assert.throws(() => successor("read", { ref: fresh }), /UNAVAILABLE/);
});
