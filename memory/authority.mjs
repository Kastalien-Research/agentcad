// The owner controls this directory. The socket never accepts administrative
// methods. An owner-local deployment cannot isolate hostile same-UID processes.
import { lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, relative, dirname, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { registryDDL } from "./registry.mjs";
import { sampleSchema } from "./topics.mjs";
import {
  get,
  check,
  parse,
  id,
  integer,
  ids,
  schema,
  z,
  uuid,
  open,
  run,
  transaction,
  hash,
  canonical,
} from "./primitives.mjs";

const features = [
  "coordination",
  "capture",
  "bodies",
  "binary",
  "sharing",
  "history",
  "sql",
  "graph",
  "rankEvidence",
  "rankTools",
  "packets",
  "hubImport",
  "backfill",
  "topicRanking",
  "investigation",
];
const permissions = [
  "coordinate",
  "publish",
  "assign",
  "witness",
  "verify",
  "accept",
  "gate",
  "capture",
  "measure",
  "agent",
  "read",
  "share",
  "withdraw",
  "import",
  "curate",
  "exposure",
  "repair",
  "relay",
];
const terms = schema({
  features: z.array(z.enum(features)).default([]),
  bodyKinds: ids.default([]),
  sharedKinds: ids.default([]),
  manualKinds: ids.default([]),
  retentionMs: integer.min(1000).optional(),
  quota: integer.min(1024).optional(),
  intervalMs: integer.min(50).optional(),
  windowMs: integer.min(50).optional(),
  pollMs: integer.min(100).optional(),
  catalog: z
    .array(schema({ name: id, description: z.string().max(300), tags: ids, version: id }))
    .max(128)
    .default([]),
  allowedMedia: z
    .array(z.enum(["text/plain", "application/octet-stream"]))
    .max(2)
    .default([]),
});
const binding = schema({
  actor: id,
  host: z.enum(["claude", "codex", "host", "hub"]),
  session: id,
  child: id.optional(),
  producer: id,
  epoch: id,
  worktree: z.string().min(1),
  permissions: z.array(z.enum(permissions)).min(1),
  destination: id,
  audience: z.enum(["private", "project"]).default("private"),
  expires: integer,
  task: id.optional(),
  run: id.optional(),
  tree: id.optional(),
  environment: id.optional(),
  toolVersion: id.optional(),
  context: id.default("initial"),
  purpose: id,
  families: ids.default([]),
  issuer: id.optional(),
  workspace: id.optional(),
  hubId: id.optional(),
  startAfter: integer.optional(),
  hubURL: z.string().url().optional(),
  hubTeam: id.optional(),
  workspaceRelay: z.boolean().default(false),
  // Cohort membership is conferred by the owner, never by a request.
  group: id.default("project"),
  classes: ids.default([]),
  tools: ids.default([]),
  trackedPaths: z.array(z.string().min(1).max(512)).max(64).default([]),
  topicSample: sampleSchema.optional(),
  bindings: z
    .array(schema({ key: id, ref: z.string().max(400).startsWith("ucmem://local/") }))
    .max(64)
    .default([]),
  originFamily: id.optional(),
  editor: z.boolean().default(false),
  noPins: z.boolean().default(false),
  activeGeneration: integer.positive().optional(),
  bootstrap: z.boolean().default(false),
  approvedLines: z
    .array(
      z
        .string()
        .min(1)
        .max(4096)
        .regex(/^[^\r\n]+$/),
    )
    .max(64)
    .default([]),
});

function outside(tree, path) {
  const rel = relative(tree, path);
  check(rel === ".." || rel.startsWith("../"), "INVALID_ROOT");
}
function verifyHome(path) {
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), "UNAUTHENTICATED");
  return realpathSync(path);
}
function identity(root) {
  const stat = statSync(root, { bigint: true });
  return hash([realpathSync(root), stat.dev, stat.ino].join("|"));
}
export function enroll(home, path, options = {}) {
  const project = projectLocation(path);
  check(!project.previous, "LEGACY_CONFIRMATION_REQUIRED");
  outside(project.root, resolve(home));
  outside(project.worktree, resolve(home));
  const policy = parse(terms, options);
  if (policy.features.includes("capture")) check(policy.retentionMs && policy.quota);
  if (policy.features.includes("coordination")) check(policy.intervalMs && policy.windowMs);
  mkdirSync(home, { mode: 0o700 });
  home = verifyHome(home);
  outside(project.root, home);
  outside(project.worktree, home);
  const db = open(join(home, "authority.sqlite"));
  try {
    db.exec(
      "CREATE TABLE control(id TEXT PRIMARY KEY, enrollment TEXT, root TEXT, policy TEXT, generation INTEGER, namespace TEXT);" +
        "CREATE TABLE approved(feature TEXT PRIMARY KEY);" +
        "CREATE TABLE grants(secret TEXT PRIMARY KEY, lease TEXT UNIQUE NOT NULL, binding TEXT, expires INTEGER);" +
        "CREATE TABLE registries(cohort TEXT PRIMARY KEY, id TEXT, stamp TEXT);" +
        "CREATE TABLE vaults(id TEXT PRIMARY KEY, incarnation TEXT, watermark INTEGER, stamp TEXT);" +
        "CREATE TABLE blocks(id TEXT, source TEXT, PRIMARY KEY(id,source));",
    );
    run(
      db,
      "INSERT INTO control VALUES(?,?,?,?,1,?)",
      uuid(),
      project.id ?? null,
      identity(project.root),
      canonical(policy),
      randomBytes(32).toString("hex"),
    );
    for (const feature of policy.features) run(db, "INSERT INTO approved VALUES(?)", feature);
  } finally {
    db.close();
  }
  return home;
}

export function openAuthority(home) {
  const file = join(verifyHome(home), "authority.sqlite");
  check(lstatSync(file).isFile(), "UNAVAILABLE");
  const db = open(file);
  if (get(db, "PRAGMA journal_mode").journal_mode !== "delete") {
    db.close();
    check(false, "FENCED");
  }
  return db;
}

function currentProject(control, worktree) {
  const project = projectLocation(worktree);
  check(
    project.worktree === worktree &&
      identity(project.root) === control.root &&
      (project.id ?? null) === control.enrollment &&
      !project.previous,
    "UNAUTHENTICATED",
  );
  return project;
}

export function issue(home, options, destination) {
  const db = openAuthority(home);
  try {
    const grant = parse(binding, options);
    check(!grant.noPins || !grant.run);
    if (grant.bootstrap)
      check(
        grant.permissions.length === 1 &&
          grant.permissions[0] === "capture" &&
          grant.producer === "native-hook" &&
          !grant.child,
      );
    if (grant.permissions.includes("relay") || grant.permissions.includes("import")) {
      check(grant.workspace && grant.hubURL && grant.hubId && grant.hubId === grant.actor);
      if (grant.permissions.includes("relay")) check(grant.hubTeam);
      const url = new URL(grant.hubURL);
      check(
        ["127.0.0.1", "[::1]"].includes(url.hostname) &&
          url.protocol === "http:" &&
          !url.password &&
          !url.username &&
          !url.search &&
          !url.hash,
      );
    }
    grant.worktree = realpathSync(grant.worktree);
    const control = get(db, "SELECT * FROM control");
    const project = currentProject(control, grant.worktree);
    const token = randomBytes(32).toString("hex");
    const lease = uuid();
    grant.approvedLines = grant.approvedLines.map(hash);
    const value = { ...grant, treeId: identity(grant.worktree), lease };
    const client = {
      token,
      socket: join(realpathSync(home), "broker.sock"),
      host: grant.host,
      lease,
      worktree: grant.worktree,
      approvedLines: grant.approvedLines,
    };
    transaction(db, () => {
      if (
        grant.permissions.some((role) => ["gate", "coordinate"].includes(role)) &&
        get(db, "SELECT 1 FROM approved WHERE feature='coordination'")
      ) {
        const file = join(home, "registry-" + hash(grant.group) + ".sqlite");
        const prior = get(db, "SELECT id FROM registries WHERE cohort=?", grant.group);
        if (!prior) {
          check(!lstatSync(file, { throwIfNoEntry: false }), "FENCED");
          const registry = open(file);
          try {
            const id = uuid();
            const stamp = uuid();
            transaction(registry, () => {
              for (const statement of registryDDL) registry.exec(statement);
              registry.exec("PRAGMA user_version=1; CREATE TABLE incarnation(id TEXT PRIMARY KEY, stamp TEXT)");
              run(registry, "INSERT INTO incarnation VALUES(?,?)", id, stamp);
            });
            run(db, "INSERT INTO registries VALUES(?,?,?)", grant.group, id, stamp);
          } finally {
            registry.close();
          }
        }
      }
      run(db, "INSERT INTO grants VALUES(?,?,?,?)", hash(token), lease, canonical(value), grant.expires);
      if (destination) {
        const path = join(realpathSync(dirname(resolve(destination))), basename(destination));
        outside(project.root, path);
        outside(project.worktree, path);
        writeFileSync(path, JSON.stringify(client) + "\n", { flag: "wx", mode: 0o600 });
      }
    });
    return client;
  } finally {
    db.close();
  }
}

export function revoke(home, lease) {
  const db = openAuthority(home);
  try {
    transaction(db, () => {
      check(run(db, "DELETE FROM grants WHERE lease=?", lease).changes === 1, "UNAVAILABLE");
    });
  } finally {
    db.close();
  }
}

// A reversible owner switch. New capabilities require fresh enrollment.
// The feature epoch invalidates snapshots, packets and release proofs. Removing
// a single lease instead affects only that binding, checked on every dispatch.
export function setFeatures(home, input) {
  const request = parse(schema({ expected: integer.positive(), features: z.array(z.enum(features)) }), input);
  const db = openAuthority(home);
  try {
    return transaction(db, () => {
      const row = get(db, "SELECT policy,generation FROM control");
      check(request.expected === row.generation, "FENCED");
      for (const name of request.features)
        check(get(db, "SELECT 1 FROM approved WHERE feature=?", name), "UNSUPPORTED");
      const policy = { ...JSON.parse(row.policy), features: [...new Set(request.features)] };
      run(db, "UPDATE control SET policy=?,generation=generation+1", canonical(policy));
      return { generation: row.generation + 1, features: policy.features };
    });
  } finally {
    db.close();
  }
}

export function authorize(db, token, time, request) {
  check(typeof token === "string" && token.length === 64, "UNAUTHENTICATED");
  const row = get(db, "SELECT * FROM grants WHERE secret=? AND expires>?", hash(token), time);
  return bind(db, row, time, request);
}

export function publisher(db, lease, time) {
  const ctx = bind(db, get(db, "SELECT * FROM grants WHERE lease=? AND expires>?", lease, time), time);
  check(ctx.permissions.includes("publish") && ctx.permissions.includes("coordinate"), "UNAUTHENTICATED");
  return ctx;
}
function bind(db, row, time, request) {
  check(row, "UNAUTHENTICATED");
  const control = get(db, "SELECT * FROM control");
  const grant = JSON.parse(row.binding);
  if (grant.bootstrap) {
    check(
      request?.op === "capture" &&
        request.params.kind === "session_open" &&
        request.params.host === grant.host &&
        !request.params.child,
      "UNAUTHENTICATED",
    );
    grant.session = parse(id, request.params.session);
    grant.bootstrap = false;
    run(db, "UPDATE grants SET binding=? WHERE lease=?", canonical(grant), row.lease);
  }
  const project = currentProject(control, grant.worktree);
  check(identity(grant.worktree) === grant.treeId, "UNAUTHENTICATED");
  return {
    ...grant,
    project,
    projectId: control.id,
    generation: control.generation,
    registry: get(db, "SELECT id,stamp FROM registries WHERE cohort=?", grant.group),
    policy: JSON.parse(control.policy),
    namespace: control.namespace,
    time,
  };
}
export { requireAccess } from "./primitives.mjs";
