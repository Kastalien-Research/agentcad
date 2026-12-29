import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { type Context, canonical, check, count, key, sha, uid } from "./trust.js";
import { type Change, assignment, delta, material, note, owned, stakeholders } from "./exchanges.js";

export const editions = [
  "CREATE TABLE r.families(id TEXT PRIMARY KEY,owner TEXT,suite TEXT,watch TEXT,last TEXT)",
  "CREATE TABLE r.editions(id TEXT PRIMARY KEY,family TEXT,bytes TEXT,digest TEXT,length INTEGER,depends TEXT,format TEXT)",
  "CREATE TABLE r.publications(serial INTEGER PRIMARY KEY,id TEXT UNIQUE,family TEXT,track TEXT,edition TEXT,ordinal INTEGER,predecessor TEXT,issuer TEXT,changed INTEGER,UNIQUE(family,track,ordinal))",
  "CREATE TABLE r.withdrawals(edition TEXT PRIMARY KEY,issuer TEXT,reason TEXT,changed INTEGER)",
  "CREATE TABLE r.runs(id TEXT PRIMARY KEY,task TEXT,owner TEXT,digest TEXT,manifest TEXT)",
  "CREATE TABLE r.active(task TEXT PRIMARY KEY,run TEXT,generation INTEGER,attempt INTEGER)",
  "CREATE TABLE r.activations(run TEXT,task TEXT,generation INTEGER,attempt INTEGER,changed INTEGER)",
  "CREATE TABLE r.loads(run TEXT,actor TEXT,attempt INTEGER,edition TEXT,digest TEXT,at INTEGER,UNIQUE(run,actor,attempt,edition))",
  "CREATE TABLE r.proofs(id TEXT PRIMARY KEY,run TEXT,attempt INTEGER,verifier TEXT,digest TEXT,target TEXT,validUntil INTEGER,stamp TEXT,report TEXT)",
  "CREATE TABLE r.accepted(id TEXT PRIMARY KEY,proof TEXT UNIQUE,actor TEXT,at INTEGER)",
  "CREATE TABLE r.receipts(actor TEXT,key TEXT,fp TEXT,result TEXT,PRIMARY KEY(actor,key))",
  "CREATE TABLE r.comparisons(producer TEXT,consumer TEXT,verifier TEXT,outcome TEXT,receipt TEXT,at INTEGER)",
].join(";");

type Family = { id: string; owner: string; suite: string; watch: string | null; last: string | null };
type Edition = {
  id: string;
  family: string;
  bytes: string;
  digest: string;
  length: number;
  depends: string;
  format: string;
};
type Pub = { id: string; edition: string; ordinal: number };
type Pin = {
  family: string;
  edition: string;
  digest: string;
  length: number;
  suite: string;
  depends: string[];
  publication: string;
};
type Manifest = {
  run: string;
  task: string;
  parent: string | null;
  project: string;
  tree: string;
  environment: string;
  pins: Pin[];
  epoch: number;
};
type Active = { run: string; generation: number; attempt: number };
type Run = { id: string; owner: string; task: string; digest: string; manifest: string };
function family(ctx: Context, id: string, write = false) {
  const f = ctx.db.one<Family>("SELECT * FROM r.families WHERE id=?", id);
  check(f && (!write || f.owner === ctx.grant.actor), "UNAVAILABLE");
  return f;
}
function edition(ctx: Context, id: string, historical = false) {
  const e = ctx.db.one<Edition>("SELECT * FROM r.editions WHERE id=?", id);
  check(e && sha(e.bytes) === e.digest && Buffer.byteLength(e.bytes) === e.length, "UNAVAILABLE");
  if (!historical) check(!ctx.db.one("SELECT 1 FROM r.withdrawals WHERE edition=?", id), "WITHDRAWN");
  return e;
}
function head(ctx: Context, id: string, track: string) {
  return ctx.db.one<Pub>(
    "SELECT * FROM r.publications WHERE family=? AND track=? ORDER BY ordinal DESC LIMIT 1",
    id,
    track
  );
}
export function ownerFamily(ctx: Context, input: unknown) {
  const p = z
    .object({ family: key, owner: key, suite: key, watch: z.string().max(256).optional() })
    .strict()
    .parse(input);
  if (p.watch)
    check(/^[\w-]+(?:\/[\w-]+)*\.(?:json|txt|md)$/.test(p.watch) && !/secret|decision|wiki/i.test(p.watch));
  ctx.db.run("INSERT INTO r.families VALUES(?,?,?,?,NULL)", p.family, p.owner, p.suite, p.watch ?? null);
  return { family: p.family };
}
export function stage(ctx: Context, input: unknown) {
  const p = z
    .object({
      family: key,
      edition: key,
      bytes: z.string().max(65536),
      depends: key.array().max(64).default([]),
      format: z.enum(["text/1", "json/1"]).default("text/1"),
    })
    .strict()
    .parse(input);
  family(ctx, p.family, true);
  if (p.format === "json/1") JSON.parse(p.bytes);
  for (const dep of p.depends) check(edition(ctx, dep).family !== p.family, "MIXED_PINS");
  check(!ctx.db.one("SELECT 1 FROM r.editions WHERE id=?", p.edition), "KEY_REUSED");
  const digest = sha(p.bytes);
  ctx.db.run(
    "INSERT INTO r.editions VALUES(?,?,?,?,?,?,?)",
    p.edition,
    p.family,
    p.bytes,
    digest,
    Buffer.byteLength(p.bytes),
    canonical([...new Set(p.depends)].sort()),
    p.format
  );
  return { edition: p.edition, digest };
}
const change = z.object({ family: key, delta }).strict();
export function preview(ctx: Context, input: unknown) {
  const p = change.parse(input);
  family(ctx, p.family, true);
  return { affected: stakeholders(ctx, p.family, p.delta), coverage: "known routes only" };
}
export function announce(ctx: Context, input: unknown) {
  const p = change.extend({ edition: key }).parse(input);
  const f = family(ctx, p.family, true);
  check(p.delta.opening && edition(ctx, p.edition).family === p.family);
  return material(ctx, p.family, p.edition, f.owner, p.delta, "proposal");
}
export function publish(ctx: Context, input: unknown) {
  const p = change
    .extend({ edition: key, expected: count, track: key.default("default"), proposal: key.optional() })
    .parse(input);
  const f = family(ctx, p.family, true);
  check(edition(ctx, p.edition).family === p.family);
  const prior = head(ctx, p.family, p.track);
  check((prior?.ordinal ?? 0) === p.expected, "HEAD_MOVED");
  const id = uid();
  const ordinal = p.expected + 1;
  ctx.db.run(
    "INSERT INTO r.publications(id,family,track,edition,ordinal,predecessor,issuer,changed) VALUES(?,?,?,?,?,?,?,?)",
    id,
    p.family,
    p.track,
    p.edition,
    ordinal,
    prior?.id ?? null,
    f.owner,
    ctx.now()
  );
  if (f.watch) ctx.db.run("UPDATE r.families SET last=? WHERE id=?", edition(ctx, p.edition).digest, f.id);
  return { ...material(ctx, p.family, p.edition, f.owner, p.delta, "publication", id, p.proposal), ordinal };
}
export function withdrawEdition(ctx: Context, input: unknown) {
  const p = z.object({ edition: key, reason: note }).strict().parse(input);
  const e = edition(ctx, p.edition);
  const f = family(ctx, e.family, true);
  ctx.db.run("INSERT INTO r.withdrawals VALUES(?,?,?,?)", e.id, f.owner, p.reason, ctx.now());
  return material(
    ctx,
    f.id,
    e.id,
    f.owner,
    delta.parse({ summary: p.reason, severity: "blocking", check: "Stop use and verify a successor." }),
    "withdrawal"
  );
}

const selector = z
  .object({ family: key, edition: key.optional(), track: key.default("default"), expected: count.optional() })
  .strict();
const resolveSchema = z
  .object({ task: key, roots: selector.array().min(1).max(32), parent: key.optional() })
  .strict();
function resolvePins(ctx: Context, roots: z.infer<typeof selector>[]) {
  const pins = new Map<string, Pin>();
  function visit(id: string, path: Set<string>, publication?: string) {
    const e = edition(ctx, id);
    const previous = pins.get(e.family);
    check(!path.has(e.family) && (!previous || previous.edition === id), "MIXED_PINS");
    if (previous) return;
    check(pins.size < 128, "LIMIT");
    const published =
      publication ??
      ctx.db.one<Pub>("SELECT * FROM r.publications WHERE edition=? ORDER BY serial DESC LIMIT 1", id)?.id;
    check(published, "UNAVAILABLE");
    const depends: string[] = JSON.parse(e.depends);
    const pin: Pin = {
      family: e.family,
      edition: id,
      digest: e.digest,
      length: e.length,
      suite: family(ctx, e.family).suite,
      depends,
      publication: published,
    };
    pins.set(e.family, pin);
    for (const dep of depends) visit(dep, new Set([...path, e.family]));
  }
  for (const root of roots) {
    const latest = head(ctx, root.family, root.track);
    if (!root.edition) check(root.expected !== undefined && root.expected === latest?.ordinal, "HEAD_MOVED");
    const id = root.edition ?? latest?.edition;
    check(id && edition(ctx, id).family === root.family, "UNAVAILABLE");
    visit(id, new Set(), root.edition ? undefined : latest?.id);
  }
  return [...pins.values()].sort((a, b) => a.family.localeCompare(b.family));
}

export function resolve(ctx: Context, input: unknown) {
  const p = resolveSchema.parse(input);
  owned(ctx, p.task);
  return { pins: resolvePins(ctx, p.roots) };
}
function current(ctx: Context, task: string) {
  return ctx.db.one<Active>("SELECT run,generation,attempt FROM r.active WHERE task=?", task);
}
function load(ctx: Context, id: string) {
  const row = ctx.db.one<Run>("SELECT * FROM r.runs WHERE id=?", id);
  check(row && sha(row.manifest) === row.digest, "UNAVAILABLE");
  const manifest: Manifest = JSON.parse(row.manifest);
  return { row, manifest };
}
function activate(ctx: Context, run: string, task: string, generation: number, attempt: number) {
  ctx.db.run(
    "INSERT INTO r.active VALUES(?,?,?,?) ON CONFLICT(task) DO UPDATE SET run=excluded.run,generation=excluded.generation,attempt=excluded.attempt",
    task,
    run,
    generation,
    attempt
  );
  ctx.db.run("INSERT INTO r.activations VALUES(?,?,?,?,?)", run, task, generation, attempt, ctx.now());
}
export function seal(ctx: Context, input: unknown) {
  const p = resolveSchema.parse(input);
  const { pins } = resolve(ctx, p);
  check(ctx.grant.environment, "INCOMPLETE");
  const active = current(ctx, p.task);
  check((active?.run ?? null) === (p.parent ?? null), "FENCED");
  const manifest: Manifest = {
    project: ctx.project,
    task: p.task,
    run: uid(),
    parent: p.parent ?? null,
    pins,
    tree: ctx.grant.tree,
    environment: ctx.grant.environment,
    epoch: ctx.epoch,
  };
  const bytes = canonical(manifest);
  const digest = sha(bytes);
  ctx.db.run("INSERT INTO r.runs VALUES(?,?,?,?,?)", manifest.run, p.task, ctx.grant.actor, digest, bytes);
  for (const pin of pins)
    ctx.db.run(
      "INSERT INTO r.refs VALUES(?,?,?,?,?,?,?)",
      uid(),
      p.task,
      pin.family,
      pin.edition,
      "sealed contract",
      "pinned",
      manifest.run
    );
  if (!active) activate(ctx, manifest.run, p.task, 1, 1);
  return { manifest, digest, active: !active };
}
function validate(ctx: Context, m: Manifest) {
  check(
    m.project === ctx.project && m.tree === ctx.grant.tree && m.environment === ctx.grant.environment,
    "FENCED"
  );
  for (const pin of m.pins) {
    const e = edition(ctx, pin.edition);
    check(
      e.digest === pin.digest &&
        e.family === pin.family &&
        pin.length === e.length &&
        pin.suite === family(ctx, pin.family).suite &&
        e.depends === canonical(pin.depends),
      "FENCED"
    );
  }
}
export function adopt(ctx: Context, input: unknown) {
  const p = z.object({ run: key, expected: count }).strict().parse(input);
  const { manifest: m } = load(ctx, p.run);
  owned(ctx, m.task);
  const active = current(ctx, m.task);
  check(active && active.generation === p.expected && m.parent === active.run, "FENCED");
  validate(ctx, m);
  const old = load(ctx, active.run).manifest;
  const invalidated = [...old.pins, ...m.pins]
    .filter(
      (pin) => !old.pins.some((o) => o.edition === pin.edition) || !m.pins.some((o) => o.edition === pin.edition)
    )
    .map((pin) => pin.family);
  activate(ctx, p.run, m.task, p.expected + 1, active.attempt + 1);
  return {
    generation: p.expected + 1,
    attempt: active.attempt + 1,
    invalidated: [...new Set(invalidated)],
    redelivery: true,
  };
}
export function inspect(ctx: Context, input: unknown) {
  const p = z.object({ run: key }).strict().parse(input);
  const { manifest, row } = load(ctx, p.run);
  return {
    manifest,
    digest: row.digest,
    active: current(ctx, row.task),
    editions: manifest.pins.map((pin) => ({
      ...pin,
      withdrawn: Boolean(ctx.db.one("SELECT 1 FROM r.withdrawals WHERE edition=?", pin.edition)),
      available: head(ctx, pin.family, "default")?.edition,
    })),
  };
}
export function compare(ctx: Context, input: unknown) {
  const p = z.object({ from: key, to: key }).strict().parse(input);
  const a = edition(ctx, p.from);
  const b = edition(ctx, p.to);
  return {
    from: a,
    to: b,
    identical: a.digest === b.digest,
    compatibility: [
      [a.id, b.id],
      [b.id, a.id],
    ].map(
      ([producer, consumer]) =>
        ctx.db.one(
          "SELECT * FROM r.comparisons WHERE producer=? AND consumer=? ORDER BY rowid DESC LIMIT 1",
          producer,
          consumer
        ) ?? { producer, consumer, outcome: "unknown" }
    ),
  };
}
export function compatibility(ctx: Context, input: unknown) {
  const p = z
    .object({ producer: key, consumer: key, outcome: z.enum(["compatible", "incompatible"]), receipt: key })
    .strict()
    .parse(input);
  edition(ctx, p.producer);
  edition(ctx, p.consumer);
  ctx.db.run(
    "INSERT INTO r.comparisons VALUES(?,?,?,?,?,?)",
    p.producer,
    p.consumer,
    ctx.grant.actor,
    p.outcome,
    p.receipt,
    ctx.now()
  );
  return { receipt: p.receipt };
}
export function checkReferences(ctx: Context, input: unknown) {
  const {
    task,
    family: id,
    track,
  } = z
    .object({ task: key, family: key, track: key.default("default") })
    .strict()
    .parse(input);
  owned(ctx, task);
  const f = family(ctx, id);
  let coverage = "registry";
  if (f.watch) {
    // Only an administrator can register a path. A draft never becomes a publication.
    coverage = "registry plus latest file only";
    const path = join(ctx.grant.worktree, f.watch);
    let digest = "missing";
    try {
      check(realpathSync(path) === path && lstatSync(path).size <= 65536);
      digest = sha(readFileSync(path));
    } catch {
      coverage = "source unavailable";
    }
    if (digest !== f.last) {
      ctx.db.run("UPDATE r.families SET last=? WHERE id=?", digest, id);
      material(
        ctx,
        id,
        head(ctx, id, track)?.edition ?? "draft",
        f.owner,
        delta.parse({
          summary: "Tracked source differs from prior observation.",
          check: "Inspect draft drift before sensitive use.",
        }),
        "poll"
      );
    }
  }
  const old = ctx.db.one<{ checked: number; reviewed: number }>(
    "SELECT * FROM r.positions WHERE task=? AND family=?",
    task,
    id
  );
  const rows = ctx.db.all<Change & { exchange: string | null; review: string | null }>(
    "SELECT c.*,e.id AS exchange,e.review FROM r.changes c LEFT JOIN r.exchanges e ON c.id=e.change AND e.task=? " +
      "WHERE c.family=? AND c.seq>? ORDER BY c.seq",
    task,
    id,
    old?.reviewed ?? 0
  );
  const checked = rows.at(-1)?.seq ?? old?.checked ?? 0;
  let reviewed = old?.reviewed ?? 0;
  for (const row of rows) {
    if (row.exchange && !row.review) break;
    reviewed = row.seq;
  }
  ctx.db.run(
    "INSERT INTO r.positions VALUES(?,?,?,?) ON CONFLICT(task,family) DO UPDATE SET checked=excluded.checked,reviewed=excluded.reviewed",
    task,
    id,
    checked,
    reviewed
  );
  const active = current(ctx, task);
  return {
    checked,
    reviewed,
    coverage,
    loaded: active && load(ctx, active.run).manifest.pins.find((p) => p.family === id)?.edition,
    available: head(ctx, id, track)?.edition,
    changes: rows,
  };
}

const runKey = z.object({ run: key, attempt: count, digest: key }).strict();
export function live(ctx: Context, p: z.infer<typeof runKey>) {
  const { row, manifest } = load(ctx, p.run);
  const a = current(ctx, row.task);
  check(a && a.run === p.run && a.attempt === p.attempt && row.digest === p.digest, "FENCED");
  validate(ctx, manifest);
  const task = assignment(ctx, row.task);
  check(task.owner === row.owner && (task.lease === null || task.lease > ctx.now()), "FENCED");
  return { row, manifest };
}
/** An archive label is not an execution binding. Check loaded digests and live
 * authority inside the same response fence, including when no new notice arrived. */
export function authorizedRun(ctx: Context) {
  const { run, actor, task } = ctx.grant;
  if (!run || !task) return false;
  const active = current(ctx, task);
  if (active?.run !== run) return false;
  try {
    const { manifest, row } = load(ctx, run);
    live(ctx, { run, digest: row.digest, attempt: active.attempt });
    return manifest.pins.every((pin) =>
      ctx.db.one(
        "SELECT 1 FROM r.loads WHERE actor=? AND run=? AND attempt=? AND edition=? AND digest=?",
        actor,
        run,
        active.attempt,
        pin.edition,
        pin.digest
      )
    );
  } catch {
    return false;
  }
}
export function consume(ctx: Context, input: unknown) {
  const p = runKey.extend({ observed: z.record(key, key) }).parse(input);
  const { manifest } = live(ctx, p);
  const actor = ctx.grant.actor;
  owned(ctx, manifest.task);
  check(
    canonical(p.observed) === canonical(Object.fromEntries(manifest.pins.map((pin) => [pin.edition, pin.digest]))),
    "MIXED_PINS"
  );
  for (const pin of manifest.pins)
    ctx.db.run(
      "INSERT INTO r.loads VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      p.run,
      actor,
      p.attempt,
      pin.edition,
      pin.digest,
      ctx.now()
    );
  return { run: p.run, attempt: p.attempt, loaded: manifest.pins.length };
}
function eligibility(ctx: Context, manifest: Manifest, attempt: number, owner: string) {
  for (const pin of manifest.pins) {
    check(
      ctx.db.one(
        "SELECT 1 FROM r.loads WHERE run=? AND actor=? AND attempt=? AND edition=? AND digest=?",
        manifest.run,
        owner,
        attempt,
        pin.edition,
        pin.digest
      ),
      "INCOMPLETE"
    );
  }
  check(!ctx.db.one("SELECT 1 FROM r.exchanges WHERE task=? AND review IS NULL", manifest.task), "REVIEW_REQUIRED");
  return sha(
    canonical([
      ctx.epoch,
      assignment(ctx, manifest.task).generation,
      ctx.db.one("SELECT max(serial) AS serial FROM r.publications"),
      ctx.db.one("SELECT max(seq) AS seq FROM r.changes"),
    ])
  );
}
export function verifyOutput(ctx: Context, input: unknown) {
  const p = runKey
    .extend({
      output: z.string().max(262144),
      target: key,
      checked: z.record(key, key),
      suites: key.array(),
      testsPassed: z.literal(true),
      governanceReceipt: key,
      impactsClearReceipt: key,
      targetReceipt: key,
    })
    .parse(input);
  const { row, manifest } = live(ctx, p);
  check(
    ctx.grant.actor !== row.owner &&
      canonical(p.checked) === canonical(Object.fromEntries(manifest.pins.map((pin) => [pin.edition, pin.digest]))),
    "INCOMPLETE"
  );
  check(
    manifest.pins.every((pin) => p.suites.includes(pin.suite)),
    "INCOMPLETE"
  );
  const stamp = eligibility(ctx, manifest, p.attempt, row.owner);
  const id = uid();
  const validUntil = Math.min(ctx.now() + 30000, ctx.grant.expires);
  const digest = sha(p.output);
  ctx.db.run(
    "INSERT INTO r.proofs VALUES(?,?,?,?,?,?,?,?,?)",
    id,
    p.run,
    p.attempt,
    ctx.grant.actor,
    digest,
    p.target,
    validUntil,
    stamp,
    canonical({ ...p, output: undefined })
  );
  return { proof: id, validUntil, outputDigest: digest };
}
export function accept(ctx: Context, input: unknown) {
  const p = runKey.extend({ proof: key, output: z.string().max(262144), target: key }).parse(input);
  const { row, manifest } = live(ctx, p);
  const stamp = eligibility(ctx, manifest, p.attempt, row.owner);
  const digest = sha(p.output);
  check(
    ctx.db.one(
      "SELECT 1 FROM r.proofs WHERE id=? AND run=? AND attempt=? AND digest=? AND target=? AND stamp=? AND validUntil>?",
      p.proof,
      p.run,
      p.attempt,
      digest,
      p.target,
      stamp,
      ctx.now()
    ),
    "FENCED"
  );
  const id = uid();
  ctx.db.run("INSERT INTO r.accepted VALUES(?,?,?,?)", id, p.proof, ctx.grant.actor, ctx.now());
  return {
    id,
    contractEvidence: {
      runId: p.run,
      manifestDigest: p.digest,
      proof: p.proof,
      target: p.target,
      outputDigest: digest,
    },
  };
}
