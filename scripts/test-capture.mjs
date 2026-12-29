// Exercise the same SQLite boundary from independent Node processes.
// Child credentials are ephemeral and never passed in argv or logged.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { initialize, grant, atomic } from "../src/memory/control.ts";
import { capture } from "../src/memory/intake.ts";
import { call } from "../src/memory/service.ts";

function setup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "memory-writers-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const tree = join(base, "source");
  mkdirSync(tree);
  const owner = initialize(join(base, "state"), tree, { features: ["capture", "text", "team", "share"] });
  const writer = grant(owner, {
    principal: "actor",
    tree,
    host: "host",
    native: "stream",
    expires: Date.now() + 120000,
    roles: ["observer", "read", "team"],
    bodyKinds: ["output"],
    shareKinds: ["output"],
  });
  return { owner, writer };
}

const child = `
import {readFileSync} from 'node:fs';
import {atomic} from './src/memory/control.ts';
import {capture} from './src/memory/intake.ts';
const {writer,when,key}=JSON.parse(readFileSync(0,'utf8'));
const result=atomic(writer,c=>{
  const ack=capture(c,{kind:'output',body:'invoice',nativeKey:key},key);
  if(when==='before') process.exit(84);
  return ack;
});
if(when==='after') process.exit(85);
console.log(result.ref);
`;
function run(writer, key, when) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let receipt = "";
    proc.stdout.on("data", (chunk) => (receipt += chunk));
    proc.on("error", reject);
    proc.on("close", (status) => resolve({ status, receipt: receipt.trim() }));
    proc.stdin.end(JSON.stringify({ writer, key, when }));
  });
}

test("one durable effect after pre-commit exit, lost acknowledgment and competing writers", async (t) => {
  const { writer } = setup(t);
  const search = (audience) => call(writer, "search", { audience, terms: ["invoice"] }).items;
  assert.equal((await run(writer, "single", "before")).status, 84);
  for (const audience of ["private", "project"]) assert.equal(search(audience).length, 0);
  assert.equal((await run(writer, "single", "after")).status, 85);
  for (const audience of ["private", "project"]) assert.equal(search(audience).length, 1);
  const receipt = call(writer, "checkReceipt", { key: "single" });
  const retry = await run(writer, "single");
  assert.equal(retry.receipt, receipt.ref);
  const results = await Promise.all(Array.from({ length: 5 }, () => run(writer, "second")));
  assert.ok(results.every((r) => r.status === 0));
  assert.equal(new Set(results.map((r) => r.receipt)).size, 1);
  for (const audience of ["private", "project"]) assert.equal(search(audience).length, 2);
});

test("1000 seeded intake orders preserve one receipt and reject changed retries", (t) => {
  const { writer } = setup(t);
  // Attempt the future position, retry through a different nonce, and
  // vary the order of the competing payloads. Every 100 seeds reopen SQL.
  for (let block = 0; block < 10; block++)
    atomic(writer, (c) => {
      for (let i = 1; i <= 100; i++) {
        const pos = block * 100 + i;
        const seed = (Math.imul(pos, 1664525) + 1013904223) >>> 0;
        const key = "native-" + pos;
        const input = { kind: "output", body: seed & 1 ? "right" : "left", nativeKey: key, position: pos };
        if (seed & 2) assert.throws(() => capture(c, { ...input, position: pos + 1 }, key), /RESYNC/);
        const one = capture(c, input, key);
        const replay = () => assert.equal(capture(c, input, seed & 8 ? key : "other-" + key).ref, one.ref);
        const conflict = () =>
          assert.throws(() => capture(c, { ...input, body: "different" }, key), /KEY_REUSED/);
        if (seed & 4) {
          replay();
          conflict();
        } else {
          conflict();
          replay();
        }
      }
    });
  atomic(writer, (c) => {
    for (const name of ["pv", "tv"]) {
      const mark = c.need("SELECT head FROM vaults WHERE actor=?", name === "tv" ? "project" : c.user.actor);
      assert.equal(mark.head, 1000);
    }
  });
});
