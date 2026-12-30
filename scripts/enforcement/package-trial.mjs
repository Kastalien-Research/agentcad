// For a fresh disposable package trial only. Never discover caches by
// scanning the temporary directory or accept a path supplied by a guest.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { packageDigest } from "./dependencies.mjs";
import { approvedInputs } from "./install.mjs";

export function trialPackages(ids, trial) {
  const state = trial.state;
  const dir = dirname(state);
  assert.equal(dirname(dir), realpathSync(tmpdir()));
  assert.match(basename(dir), /^uc-(?:program|packages)-[a-zA-Z0-9]{6}$/);
  assert.equal(state, join(dir, "operator"));
  assert.equal(realpathSync(state), state);
  assert.equal(lstatSync(state).uid, ids.clientUid);
  assert.equal(lstatSync(state).mode & 0o077, 0);
  const files = readdirSync(state).filter(file => /^packages-[a-f0-9]{64}\.json$/.test(file));
  if (!files.length) return;
  assert.equal(files.length, 1);
  const policy = JSON.parse(readFileSync(join(state, "policy.json")));
  assert.equal(policy.repository, join(dir, "mirror.git"));
  const record = JSON.parse(readFileSync(join(state, files[0])));
  assert.equal(record.id, approvedInputs(policy).id);
  const { root, packages } = record;
  assert.match(root, /^\/private\/tmp\/uc-packages-[A-Za-z0-9]{6}$/);
  assert.equal(realpathSync(root), root);
  const info = lstatSync(root);
  assert.ok(info.isDirectory() && info.uid === ids.clientUid && info.gid === record.gid);
  assert.equal(info.mode & 0o777, 0o750);
  assert.deepEqual(readdirSync(root), ["node_modules"]);
  const modules = join(root, "node_modules");
  const environment = { inputs: record.id, packages, build: policy.build };
  function verify() {
    assert.equal(lstatSync(root).ino, info.ino);
    assert.equal(packageDigest(modules), packages);
  }
  verify();
  function access() {
    // Run the real OS permission checks without modifying a package.
    function probe() {
      const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
      const [host, uid, modules] = process.argv.slice(1);
      if (process.env.SV_PROFILE !== "default" || process.env.SV_NO_SANDBOX || process.env.SV_HOST_USER !== host ||
          os.userInfo().username !== "sandvault-" + host || String(process.getuid()) !== uid) throw new Error("Wrong guest.");
      const results = [];
      for (const name of ["zod/package.json", "typescript/bin/tsc"]) {
        const file = path.join(modules, name);
        if (!fs.readFileSync(file).length) throw new Error("Unreadable package.");
        let refusal;
        try { fs.closeSync(fs.openSync(file, "r+")); }
        catch (error) { refusal = error.code; }
        if (!["EACCES", "EPERM", "EROFS"].includes(refusal)) throw new Error("Writable package.");
        results.push({ name, refusal });
      }
      for (const name of [modules, path.dirname(modules)]) {
        try { fs.accessSync(name, fs.constants.W_OK); }
        catch (error) { if (["EACCES", "EPERM", "EROFS"].includes(error.code)) continue; throw error; }
        throw new Error("Writable directory.");
      }
      console.log(JSON.stringify({ uid: process.getuid(), results }));
    }
    const data = JSON.parse(execFileSync("/opt/homebrew/bin/sv", ["--profile", "default", "--no-build",
      "shell", "/Users/Shared/sv-" + ids.host, "--", "/opt/homebrew/bin/node", "-e", "(" + probe + ")()",
      ids.host, String(ids.guestUid), modules], { encoding: "utf8", timeout: 30000,
      env: { HOME: ids.homedir, USER: ids.host, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" } }));
    assert.equal(data.uid, ids.guestUid);
    assert.equal(data.results.length, 2);
    verify();
    return data;
  }
  return { environment, verify, access, remove() { verify(); rmSync(root, { recursive: true }); } };
}
