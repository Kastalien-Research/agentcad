// Package managers run on the host only on the operator's approved base.
// Never install a request, a branch, an example or a candidate. The guest
// sees a dependency directory, not the install workspace or the host store.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { digest } from "../acceptance/files.mjs";
import { exportTree } from "./snapshot.mjs";
import { observationError } from "./observation-errors.mjs";

const lists = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const fields = [...lists, "peerDependenciesMeta", "bundledDependencies", "bundleDependencies",
  "overrides", "resolutions", "packageManager", "pnpm", "workspaces", "catalog", "catalogs"];
const locks = ["pnpm-lock.yaml", "package-lock.json"];
const config = new Set([...locks, "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb",
  "pnpm-workspace.yaml", ".pnpmfile.cjs", ".pnpmfile.mjs", ".npmrc", ".yarnrc.yml"]);
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === "object" ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// Keep scripts, versions and unrelated manifest edits available to the
// task. Bind every dependency declaration, including nested manifests.
export function dependencyInputs(files) {
  const entries = [];
  let manifest, lock;
  for (const { name, data } of files) {
    const parts = name.normalize("NFD").toLowerCase().split("/");
    if (parts.includes("node_modules")) throw observationError("DEPENDENCY_CHANGE");
    const leaf = parts.at(-1);
    if (leaf === "package.json") {
      let value;
      try {
        value = JSON.parse(Buffer.from(data, "base64"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      } catch { throw observationError("DEPENDENCY_CHANGE"); }
      const declarations = Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
      if (Object.keys(declarations).length) entries.push([name, canonical(declarations)]);
      if (name === "package.json") manifest = declarations;
    } else if (config.has(leaf)) {
      entries.push([name, digest(data)]);
      if (locks.includes(name)) lock = lock ? { conflict: true } : { name, data };
    }
  }
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { id: entries.length ? digest(entries) : null, manifest, lock };
}

export function requireInputs(id, files) {
  if (dependencyInputs(files).id !== id) throw observationError("DEPENDENCY_CHANGE");
}

// A literal file requirement can otherwise change a manifest without
// making any program observation. Check the independently rebuilt tree too.
export function checkChangedDependencies(policy, snapshot) {
  const affected = snapshot.changed.some(name => {
    const parts = name.normalize("NFD").toLowerCase().split("/");
    return parts.includes("node_modules") || parts.at(-1) === "package.json" || config.has(parts.at(-1));
  });
  if (affected) requireInputs(dependencyInputs(exportTree(policy.repository, policy.base)).id,
    exportTree(snapshot.dir, snapshot.tree));
}

function validateLock(lock) {
  // Only the trusted, frozen single-root formats used here. No local paths,
  // Git checkouts, executable hooks or mutable package references.
  const text = Buffer.from(lock.data, "base64").toString("utf8");
  const reject = () => { throw observationError("DEPENDENCY_LAYOUT"); };
  if (lock.name === "pnpm-lock.yaml") {
    const importers = /^importers:\s*\n([\s\S]+?)^packages:/m.exec(text)?.[1];
    const packages = /^packages:\s*\n([\s\S]+?)^snapshots:/m.exec(text)?.[1];
    const names = importers?.match(/^  \S.*:$/gm);
    const resolutions = packages?.match(/^    resolution: .+$/gm);
    if (!/^lockfileVersion: ['"]?9\.0['"]?\s*$/m.test(text) || names?.length !== 1 ||
        names[0] !== "  .:" || !resolutions?.length ||
        resolutions.length !== packages.match(/^  \S.*:$/gm)?.length ||
        resolutions.some(line => !/[{ ,]integrity: sha(?:256|384|512)-[a-zA-Z0-9+/]+=*[,}]/.test(line) ||
          /(?:[ {,](?:directory|repo|type|path|commit):|tarball: (?!https:\/\/))/.test(line))) reject();
    return;
  }
  let data;
  try { data = JSON.parse(text); } catch { reject(); }
  if (![2, 3].includes(data?.lockfileVersion) || !data.packages?.[""]) reject();
  for (const [name, dep] of Object.entries(data.packages)) {
    if (!name) continue;
    if (!name.startsWith("node_modules/") || dep?.link || !(dep?.inBundle ||
        /^https:\/\/[a-zA-Z0-9.-]+\//.test(dep?.resolved) &&
        /^sha(?:256|384|512)-[a-zA-Z0-9+/]+=*$/.test(dep.integrity))) reject();
  }
}

export function approvedInputs(policy) {
  const inputs = dependencyInputs(exportTree(policy.repository, policy.base));
  const { manifest, lock } = inputs;
  if (!lists.some(field => Object.keys(manifest?.[field] ?? {}).length)) return inputs;
  if (!lock || lock.conflict) throw observationError("DEPENDENCY_LOCK");
  if (manifest.workspaces || manifest.pnpm?.patchedDependencies ||
      lists.some(field => Object.values(manifest[field] ?? {}).some(spec =>
        typeof spec !== "string" || /^(?:\.|\/|~\/|file:|link:|workspace:|portal:|patch:|git|ssh:|github:|bitbucket:|gitlab:)/i.test(spec)))) {
    throw observationError("DEPENDENCY_LAYOUT");
  }
  validateLock(lock);
  return { ...inputs, install: true };
}

function pnpm(manifest, home) {
  const root = join(homedir(), "Library/pnpm");
  const version = /^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/.exec(manifest.packageManager ?? "")?.[1];
  const manager = version && join(root, ".tools/pnpm", version, "node_modules/pnpm/bin/pnpm.mjs");
  const tool = manager && existsSync(manager) ? manager : "/opt/homebrew/bin/pnpm";
  const args = [tool, "install", "--ignore-pnpmfile", "--ignore-scripts", "--frozen-lockfile",
    "--ignore-workspace", "--package-import-method=copy", "--config.prefer-symlinked-executables=true",
    "--config.fetch-retries=0", "--child-concurrency=1", "--network-concurrency=2"];
  const cache = join(home, "cache");
  mkdirSync(cache);
  const records = "lockfile-verified.jsonl";
  const prior = join(homedir(), "Library/Caches/pnpm", records);
  // pnpm checks this private copy against the lock hash and its policies.
  if (existsSync(prior)) copyFileSync(prior, join(cache, records));
  args.push("--cache-dir", cache);
  const store = join(root, "store");
  const warm = Number(version?.split(".")[0]) >= 11 && existsSync(join(store, "v11/index.db"));
  return { args, offline: warm ? ["--frozen-store", "--offline", "--store-dir", store] : undefined };
}

// The caller supplies a fresh, private staging directory. Only the root
// dependency fields and lock enter it. No scripts, project config, auth,
// shell, preloads or inherited package-manager settings are forwarded.
export function installBase(policy, dir) {
  const { manifest, lock, install, id } = approvedInputs(policy);
  if (!install) throw observationError("DEPENDENCY_LOCK");
  const home = join(dir, "home");
  mkdirSync(home, { mode: 0o700 });
  const pkg = Object.fromEntries([...lists, "peerDependenciesMeta", "overrides"]
    .filter(key => manifest[key]).map(key => [key, manifest[key]]));
  const bytes = Buffer.from(lock.data, "base64");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, ...pkg }), { flag: "wx" });
  writeFileSync(join(dir, lock.name), bytes, { flag: "wx" });
  const { args, offline } = lock.name === "pnpm-lock.yaml" ? pnpm(manifest, home) : {
    args: ["/opt/homebrew/bin/npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=0"],
  };
  const run = extra => spawnSync(process.execPath, [...args, ...extra], {
    cwd: dir, timeout: 120000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: home, TMPDIR: home, CI: "true",
      npm_config_globalconfig: join(home, "global.npmrc"), npm_config_userconfig: join(home, "user.npmrc"),
      PNPM_MAX_WORKERS: "1", GOMAXPROCS: "1", NO_UPDATE_NOTIFIER: "1" },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
  });
  let result = run(offline ?? []);
  if (offline && result.status !== 0 && !result.error && !result.signal &&
      /ERR_PNPM_(?:NO_OFFLINE_TARBALL|NO_OFFLINE_META|FROZEN_STORE_MISSING)/.test(result.stdout + result.stderr)) {
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    result = run([]);
  }
  if (result.error || result.signal || result.status !== 0 ||
      !readFileSync(join(dir, lock.name)).equals(bytes)) throw observationError("DEPENDENCY_INSTALL");
  // These installation receipts contain a timestamp or host paths. The
  // runtime needs only the imported package files and relative links.
  for (const name of [".modules.yaml", ".package-map.json", ".pnpm-workspace-state-v1.json"]) {
    rmSync(join(dir, "node_modules", name), { force: true });
  }
  return id;
}
