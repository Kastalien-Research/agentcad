import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { authenticate, initAuthority, issue, openAuthority } from "../src/memory/authority.ts";
import { execute } from "../src/memory/broker.ts";
import { atomic, schema } from "../src/memory/kernel.ts";
import { attach } from "../src/memory/vault.ts";
import { admit } from "../src/memory/observations.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "memory-crash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "code"),
    home = join(root, "vault");
  mkdirSync(tree);
  initAuthority(home, tree, {
    enabled: ["capture", "team", "bodies", "share", "sql"],
    retentionMs: 300000,
    quotaBytes: 1024 * 1024,
    bodyKinds: ["result"],
    standing: ["result"],
  });
  const a = {
    actor: "a",
    host: "executor",
    nativeSession: "s1",
    sourceEpoch: "e1",
    roles: ["read", "execute"],
    audiences: ["owner", "project"],
    destination: "operator",
    tree,
    snapshot: "snapshot",
    validator: "v",
    environment: "e",
    toolVersion: "t",
    expires: Date.now() + 300000,
    formats: ["text"],
    shareKinds: ["result"],
  };
  const { token } = issue(home, a);
  const other = issue(home, { ...a, actor: "b", nativeSession: "s2", roles: ["read"], audiences: ["project"] });
  const get = (op, params) =>
    execute(home, other.token, { schema, op, requestId: "reader", params: { audience: "project", ...params } });
  return { home, token, get };
}

for (const stage of ["before", "after"])
  test("independent writer dies " + stage + " transaction commit, retry admits one copy", (t) => {
    const f = fixture(t);
    const call = {
      schema,
      requestId: "once",
      op: "result",
      params: { action: "check", text: "unambiguous", outcome: "failure", turn: "t" },
    };
    const script = [
      'import {DatabaseSync} from "node:sqlite";',
      'import {readFileSync} from "node:fs";',
      'import {execute} from "./src/memory/broker.ts";',
      "const {home,token,call,stage}=JSON.parse(readFileSync(0));",
      "const real=DatabaseSync.prototype.exec;",
      "DatabaseSync.prototype.exec=function(sql){",
      ' if(sql==="COMMIT" && stage==="before") process.kill(process.pid,"SIGKILL");',
      " const result=real.call(this,sql);",
      ' if(sql==="COMMIT" && stage==="after") process.kill(process.pid,"SIGKILL");',
      " return result;",
      "};",
      "execute(home,token,call);",
    ].join("\n");
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      input: JSON.stringify({ ...f, call, stage }),
      timeout: 5000,
      encoding: "utf8",
    });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal(f.get("search", { terms: ["unambiguous"] }).items.length, Number(stage === "after"));
    const receipt = execute(f.home, f.token, call);
    assert.deepEqual(execute(f.home, f.token, call).items, receipt.items);
    assert.equal(f.get("search", { terms: ["unambiguous"] }).items.length, 1);
    assert.throws(
      () => execute(f.home, f.token, { ...call, params: { ...call.params, text: "changed" } }),
      /KEY_REUSED/,
    );
  });

test("literal discovery and exact reads work beyond a single SQL window", (t) => {
  const f = fixture(t);
  const db = openAuthority(f.home);
  try {
    atomic(db, () => {
      const ctx = authenticate(db, f.home, f.token, Date.now());
      const owner = attach(ctx, "owner", true),
        team = attach(ctx, "project", true);
      for (let i = 0; i < 2010; i++) {
        const call = {
          schema,
          op: "result",
          requestId: "seq" + i,
          params: { action: "check" + i, outcome: "failure", text: i === 2009 ? "needle" : "routine" },
        };
        const receipt = admit(ctx, owner, team, call);
        assert.deepEqual(admit(ctx, owner, team, call), receipt);
      }
    });
  } finally {
    db.close();
  }
  assert.throws(() => f.get("query", { sql: "SELECT count(*) FROM events" }), /LIMIT/);
  const hits = f.get("search", { terms: ["needle"] }).items;
  assert.equal(hits.length, 1);
  assert.equal(f.get("sessions", { host: "executor" }).items[0].session_ref, hits[0].session);
  assert.equal(f.get("sessions", { host: "codex" }).items.length, 0);
  assert.equal(f.get("read", { ref: hits[0].ref, encoding: "text" }).items[0].content, "needle");
});
