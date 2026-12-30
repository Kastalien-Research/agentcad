// For disposable managed trials only. No marketplace install, existing
// enrollment, existing credential, caller-supplied reviewer or account setup.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { original, revision } from "../acceptance/files.mjs";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { publicAuthority } from "../../plugins/unicomplex-impact/verifier.mjs";
import { reviewIdentity } from "./review-session.mjs";

const repo = realpathSync(join(import.meta.dirname, "../.."));
const temporary = realpathSync(tmpdir());
let lock;

// Check identities before creating any trial directories or starting Docker.
// A process-scoped SQLite lock is automatically released on exit.
export function requireManagedTrial() {
  const ids = reviewIdentity();
  if (lock) return ids;
  const { bavail, bsize } = statfsSync(temporary);
  assert.ok(bavail * bsize > 8 * 1024 ** 3, "Insufficient space for a disposable trial");
  if (process.env.SV_PROFILE || process.env.NODE_OPTIONS) throw new Error("Use the operator's clean environment.");
  const file = join(temporary, "unicomplex-managed-trial-" + process.getuid() + ".sqlite");
  const prior = lstatSync(file, { throwIfNoEntry: false });
  if (prior) assert.ok(prior.isFile() && prior.nlink === 1 && prior.uid === process.getuid());
  lock = new DatabaseSync(file);
  try { lock.exec("BEGIN IMMEDIATE"); }
  catch { lock.close(); lock = undefined; throw new Error("A managed trial is already running."); }
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENTCAD_|UNICOMPLEX_|UC_TRIAL_|COMPOSE_|GIT_)/.test(key)) delete process.env[key];
  }
  process.env.GOMAXPROCS = "1";
  return ids;
}

export function prepareManagedTrial(root, cwd, request, applications = [], build) {
  assert.ok(lock, "Check the real profiles and acquire the trial lock first.");
  const { clientUid, guestUid } = reviewIdentity();
  const env = process.env;
  assert.equal(dirname(root), temporary);
  assert.match(basename(root), /^uc-[a-z-]+[a-zA-Z0-9]{6}$/);
  assert.equal(realpathSync(root), root);
  assert.equal(dirname(realpathSync(cwd)), root);
  assert.equal(dirname(realpathSync(request)), root);
  assert.equal(lstatSync(root).uid, clientUid);
  assert.equal(lstatSync(root).mode & 0o077, 0);
  assert.equal(env.UNICOMPLEX_STATE_DIR, join(root, "state"));
  assert.equal(env.UNICOMPLEX_HUB_TOKEN_FILE, join(root, "key"));
  assert.match(env.COMPOSE_PROJECT_NAME, /^uc-[a-z-]+[a-f0-9-]{8,12}$/);
  assert.ok(env.UNICOMPLEX_HUB_IMAGE?.startsWith(env.COMPOSE_PROJECT_NAME + ":"));
  assert.ok(Number(env.UNICOMPLEX_HUB_PORT) > 1024 && env.UNICOMPLEX_HUB_PORT !== "1731");
  assert.ok(!projectLocation(cwd).id && !env.UNICOMPLEX_HUB_TOKEN && !env.UNICOMPLEX_REVIEW_KEY_FILE);
  for (const name of [env.UNICOMPLEX_STATE_DIR, env.UNICOMPLEX_HUB_TOKEN_FILE, join(root, "mirror.git")]) {
    assert.ok(!lstatSync(name, { throwIfNoEntry: false }), "Use a fresh trial directory.");
  }
  assert.ok(original(request, cwd).trim());
  const repository = join(root, "mirror.git");
  const state = join(root, "operator");
  assert.ok(Buffer.byteLength(join(state, "review.sock")) <= 100, "Use a shorter temporary directory.");
  mkdirSync(state, { mode: 0o700 });
  const base = revision(cwd);
  execFileSync("/usr/bin/git", ["clone", "--quiet", "--no-local", "--bare", "--template=", cwd, repository],
    { cwd: root, timeout: 15000, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  assert.equal(revision(repository), base);
  const policy = { clientUid, guestUid, repository, base, managedRequest: request, applications, delivery: "local",
    ...(build && { build }) };
  writeFileSync(join(state, "policy.json"), JSON.stringify(policy), { flag: "wx", mode: 0o600 });
  env.UNICOMPLEX_VERIFIER_STATE = state;
  const publicFile = execFileSync(process.execPath,
    ["--disable-sigusr1", join(repo, "scripts/enforcement/key.mjs"), cwd, "sandvault"],
    { cwd: repo, timeout: 60000, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  const pin = publicAuthority(publicFile);
  assert.ok(pin.managed);
  assert.equal(pin.socket, join(state, "review.sock"));
  assert.deepEqual(JSON.parse(readFileSync(join(state, "policy.json"))), policy);
  env.UNICOMPLEX_REVIEW_KEY_FILE = publicFile;
  env.UC_TRIAL_PUBLIC_DESCRIPTOR = publicFile;
  return { state, repository, pin };
}
