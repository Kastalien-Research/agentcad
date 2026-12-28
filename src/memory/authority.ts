import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import {
  atomic,
  canonical,
  connect,
  digest,
  expect,
  hash,
  host,
  id,
  natural,
  parse,
  required,
  row,
  run,
  secret,
  uid,
  type DB,
} from "./kernel.js";

// Each grant is a fresh capability, separate from the named worker and from a
// Hub identity. Never trust a request field to add a privilege or switch trees.
const roles = z.enum([
  "read",
  "report",
  "observe",
  "execute",
  "import",
  "curate",
  "release",
  "coordinate",
  "publish",
  "verify",
  "manage",
  "deliver",
]);
const features = z.enum([
  "capture",
  "bodies",
  "share",
  "team",
  "sql",
  "state",
  "evidence",
  "tools",
  "packets",
  "import",
  "score",
  "coordination",
]);
export const policySchema = z
  .object({
    enabled: z.array(features).default([]),
    retentionMs: natural.min(1000),
    quotaBytes: natural.min(1024),
    standing: z.array(id).default([]),
    bodyKinds: z.array(id).default([]),
    intervalMs: natural.min(100).optional(),
    windowMs: natural.min(100).optional(),
    allowedTools: z
      .array(
        z
          .object({
            name: id,
            description: z.string().max(256),
            tags: z.array(id).max(12),
            schema: digest,
            recheck: z.boolean().optional(),
          })
          .strict(),
      )
      .max(256)
      .default([]),
  })
  .strict()
  .refine(
    (p) =>
      !p.enabled.includes("coordination") ||
      (p.intervalMs != null && p.windowMs != null && p.windowMs >= p.intervalMs),
  );
export type Policy = z.infer<typeof policySchema>;
export const grantSchema = z
  .object({
    actor: id,
    host,
    nativeSession: id,
    child: id.default("parent"),
    sourceEpoch: id,
    tree: z.string().min(1),
    snapshot: id,
    environment: id,
    validator: id,
    toolVersion: id,
    destination: z.enum(["operator", "client", "model", "service"]),
    roles: z.array(roles).min(1),
    audiences: z.array(z.enum(["owner", "project"])).min(1),
    task: id.optional(),
    run: id.optional(),
    attempt: natural.optional(),
    expires: natural,
    origin: id.optional(),
    workspace: id.optional(),
    hubAgent: id.optional(),
    publisherFamilies: z.array(id).default([]),
    formats: z.array(z.enum(["text", "binary", "metadata"])).default(["metadata"]),
    shareKinds: z.array(id).default([]),
    controls: z.array(id).default([]),
    resources: z
      .array(z.object({ path: z.string().min(1).max(512), family: id, edition: id.optional() }).strict())
      .max(128)
      .default([]),
  })
  .strict();
export type Role = z.infer<typeof roles>;
export type Access = z.infer<typeof grantSchema> & { key: string; treeKey: string };
export interface Project {
  authority: string;
  project: string;
  root: string;
  marker: string | null;
  rootKey: string;
  policy: Policy;
  epoch: number;
  key: string;
}
export interface Context {
  db: DB;
  project: Project;
  access: Access;
  now: number;
  home: string;
}
export function permit(ctx: Context, role: Role) {
  expect(ctx.access.roles.includes(role), "UNAUTHENTICATED");
}
export const enabled = (ctx: Context, feature: z.infer<typeof features>) =>
  ctx.project.policy.enabled.includes(feature);

export function directoryIdentity(dir: string) {
  const stat = statSync(dir, { bigint: true });
  return hash(canonical([realpathSync(dir), String(stat.dev), String(stat.ino)]));
}
function commonRoot(dir: string) {
  try {
    const git = realpathSync(
      execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
    return dirname(git);
  } catch {
    return realpathSync(dir);
  }
}
function privateRoot(home: string) {
  const stat = lstatSync(home);
  expect(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid?.(), "UNAVAILABLE");
}
export function initAuthority(
  home: string,
  root: string,
  policy: unknown,
  enrollment?: { id: string; state: string; root: string; marker: string },
) {
  const rules = parse(policySchema, policy);
  root = commonRoot(root);
  const location = resolve(realpathSync(dirname(home)), relative(dirname(home), home));
  expect(!existsSync(location) && !location.startsWith(root + sep) && location !== root);
  let ancestor = dirname(location);
  while (ancestor !== dirname(ancestor)) {
    expect(!existsSync(join(ancestor, ".git")));
    ancestor = dirname(ancestor);
  }
  if (enrollment) {
    expect(root === enrollment.root && id.safeParse(enrollment.id).success);
    expect(
      realpathSync(enrollment.marker) === join(root, ".git", "unicomplex-id") ||
        realpathSync(enrollment.marker) === join(root, ".claude", "state", "unicomplex-id"),
    );
  }
  mkdirSync(location, { mode: 0o700 });
  const db = connect(join(location, "authority.sqlite"), true);
  const project: Project = {
    authority: uid(),
    project: enrollment?.id ?? uid(),
    root,
    rootKey: directoryIdentity(root),
    marker: enrollment?.marker ?? null,
    policy: rules,
    epoch: 1,
    key: secret(),
  };
  try {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA user_version=1;" + controlSchema);
    run(db, "INSERT INTO project VALUES(1,?)", canonical(project));
    if (enrollment && rules.enabled.includes("coordination")) {
      const dir = join(enrollment.state, enrollment.id);
      mkdirSync(dir, { mode: 0o700, recursive: true });
      writeFileSync(
        join(dir, "reviews-v1.json"),
        canonical({ authority: project.authority, project: project.project, home: location }),
        { flag: "wx", mode: 0o600 },
      );
    }
    return { authority: project.authority, project: project.project };
  } finally {
    db.close();
  }
}
export function openAuthority(home: string): DB {
  privateRoot(home);
  const db = connect(join(home, "authority.sqlite"));
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    db.close();
    throw new Error("Unsupported control file");
  }
  return db;
}
export function projectAt(db: DB): Project {
  const project = JSON.parse(
    required<{ data: string }>(db, "SELECT data FROM project WHERE id=1").data,
  ) as Project;
  expect(directoryIdentity(project.root) === project.rootKey, "UNAVAILABLE");
  if (project.marker) {
    const { readFileSync } = process.getBuiltinModule("node:fs")!;
    expect(readFileSync(project.marker, "utf8").trim() === project.project, "UNAVAILABLE");
  }
  return project;
}

export function issue(home: string, input: unknown, now = Date.now()) {
  const db = openAuthority(home);
  try {
    return atomic(db, () => {
      const project = projectAt(db);
      const g = parse(grantSchema, input);
      g.tree = realpathSync(g.tree);
      expect(commonRoot(g.tree) === project.root && g.expires > now);
      // The same authorized host session cannot speak for several people.
      const other = row<{ actor: string }>(
        db,
        "SELECT actor FROM grants WHERE host=? AND native=? AND child=? AND tree=?",
        g.host,
        g.nativeSession,
        g.child,
        g.tree,
      );
      expect(!other || other.actor === g.actor, "KEY_REUSED");
      const token = secret();
      expect(g.actor !== "workspace" || g.roles.includes("manage"), "UNAUTHENTICATED");
      for (const item of g.resources) expect(resolve(g.tree, item.path).startsWith(g.tree + sep), "INVALID");
      const access: Access = { ...g, key: uid(), treeKey: directoryIdentity(g.tree) };
      run(
        db,
        "INSERT INTO grants VALUES(?,?,?,?,?,?,?,?,?,0)",
        access.key,
        hash(token),
        g.actor,
        g.host,
        g.nativeSession,
        g.child,
        g.tree,
        g.expires,
        canonical(access),
      );
      return { key: access.key, token };
    });
  } finally {
    db.close();
  }
}
export function revoke(home: string, key: string) {
  const db = openAuthority(home);
  try {
    atomic(db, () => {
      expect(run(db, "UPDATE grants SET revoked=1 WHERE key=?", key).changes, "UNAVAILABLE");
    });
  } finally {
    db.close();
  }
}
export function authenticate(db: DB, home: string, token: string, now: number): Context {
  const record = row<{ binding: string }>(
    db,
    "SELECT binding FROM grants WHERE token=? AND revoked=0 AND expires>?",
    hash(token),
    now,
  );
  expect(record, "UNAUTHENTICATED");
  const access: Access = JSON.parse(record.binding);
  expect(directoryIdentity(access.tree) === access.treeKey, "UNAUTHENTICATED");
  return { db, home, project: projectAt(db), access, now };
}

const controlSchema = `
CREATE TABLE project(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE grants(key TEXT PRIMARY KEY, token TEXT UNIQUE, actor TEXT, host TEXT, native TEXT, child TEXT,
  tree TEXT, expires INTEGER, binding TEXT, revoked INTEGER);
CREATE TABLE commands(principal TEXT, nonce TEXT, fingerprint TEXT, receipt TEXT, PRIMARY KEY(principal,nonce));
CREATE TABLE vaults(audience TEXT PRIMARY KEY, name TEXT UNIQUE, incarnation TEXT, cut INTEGER, epoch INTEGER, stamp TEXT);
CREATE TABLE denied(audience TEXT, source TEXT, PRIMARY KEY(audience,source));
CREATE TABLE released(owner TEXT, local TEXT, shared TEXT, PRIMARY KEY(owner,local));
CREATE TABLE duties(task TEXT PRIMARY KEY, owner TEXT, generation INTEGER, modules TEXT, lease INTEGER, hub TEXT);
CREATE TABLE watch(task TEXT, family TEXT, property TEXT, edition TEXT, basis TEXT, checked INTEGER, reviewed INTEGER,
  PRIMARY KEY(task,family,property,basis));
CREATE TABLE editions(id TEXT PRIMARY KEY, family TEXT, producer TEXT, bytes BLOB, sha TEXT, deps TEXT, suite TEXT, media TEXT);
CREATE TABLE publications(position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, family TEXT, serial INTEGER,
  edition TEXT, kind TEXT, producer TEXT, at INTEGER, reason TEXT, assumption TEXT, UNIQUE(family,serial));
CREATE TABLE manifests(id TEXT PRIMARY KEY, task TEXT, digest TEXT, body TEXT);
CREATE TABLE active(task TEXT PRIMARY KEY, run TEXT, generation INTEGER);
CREATE TABLE loads(run TEXT, generation INTEGER, actor TEXT, edition TEXT, digest TEXT, PRIMARY KEY(run,generation,actor,edition));
CREATE TABLE proofs(id TEXT PRIMARY KEY, run TEXT, generation INTEGER, digest TEXT, cut INTEGER, report TEXT, until INTEGER);
CREATE TABLE acceptances(id TEXT PRIMARY KEY, proof TEXT UNIQUE, at INTEGER);
CREATE TABLE exchanges(id TEXT PRIMARY KEY, change TEXT, task TEXT, producer TEXT, generation INTEGER,
  basis TEXT, contact INTEGER, review TEXT, UNIQUE(change,task,generation));
CREATE TABLE messages(position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchange TEXT REFERENCES exchanges(id),
  author TEXT, target TEXT, text TEXT, at INTEGER, reply TEXT, wants INTEGER, ack TEXT, next INTEGER, until INTEGER, delivered INTEGER);
CREATE TABLE pings(id TEXT PRIMARY KEY, message TEXT REFERENCES messages(id), slot INTEGER, due INTEGER,
  state TEXT, tries INTEGER, UNIQUE(message,slot));
CREATE TABLE hub_queue(id TEXT PRIMARY KEY, actor TEXT, op TEXT, args TEXT, result TEXT);
CREATE TABLE drift(id TEXT PRIMARY KEY, task TEXT, family TEXT, edition TEXT, at INTEGER, source TEXT, producer TEXT, cleared INTEGER);
CREATE TABLE credits(stream TEXT PRIMARY KEY, next INTEGER, epoch INTEGER);
CREATE TABLE human_rulings(exchange TEXT PRIMARY KEY, decision TEXT, principal TEXT, at INTEGER);
`;
