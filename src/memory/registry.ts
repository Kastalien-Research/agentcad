import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { z } from "zod";
import {
  canonical,
  digest,
  expect,
  Fault,
  hash,
  id,
  label,
  natural,
  parse,
  required,
  row,
  rows,
  run,
  uid,
} from "./kernel.js";
import { enabled, permit, type Context, type Role } from "./authority.js";
import {
  assign,
  channel,
  dispatch,
  duty,
  inbox,
  openExchange,
  own,
  queueHub,
  reply,
  rule,
  type Duty,
  type Publication,
  type Watch,
} from "./messages.js";

export const coordinationOps: Record<string, Role> = {
  assign: "manage",
  stageEdition: "publish",
  publish: "publish",
  previewImpact: "publish",
  withdrawEdition: "publish",
  inspect: "coordinate",
  compare: "coordinate",
  reference: "coordinate",
  checkReferences: "coordinate",
  seal: "coordinate",
  resolve: "coordinate",
  adopt: "coordinate",
  manifest: "coordinate",
  attestConsumption: "execute",
  verifyOutput: "verify",
  commitAcceptance: "verify",
  inbox: "coordinate",
  channel: "coordinate",
  reply: "coordinate",
  pings: "coordinate",
  received: "deliver",
  observeSource: "execute",
  rule: "manage",
};
export const coordinationReads = new Set([
  "inspect",
  "compare",
  "previewImpact",
  "resolve",
  "manifest",
  "inbox",
  "channel",
]);
const change = z
  .object({
    edition: id,
    expected: natural,
    reason: label,
    contact: label.optional(),
    assumptions: z.array(id).max(32).default([]),
    tasks: z.array(id).max(32).default([]),
    properties: z.array(label).max(32).default([]),
  })
  .strict();
const ref = z
  .object({
    task: id,
    family: id,
    property: label,
    edition: id.optional(),
    basis: z.enum(["opened", "declared", "assumption", "retained", "verified", "possible"]),
  })
  .strict();
type Reference = z.infer<typeof ref>;
interface Edition {
  id: string;
  family: string;
  producer: string;
  bytes: Uint8Array;
  sha: string;
  deps: string;
  suite: string;
  media: string;
}
interface Pointer {
  task: string;
  run: string;
  generation: number;
}
interface Manifest {
  id: string;
  task: string;
  digest: string;
  body: string;
}
interface Pin {
  family: string;
  edition: string;
  publication: string;
  serial: number;
  sha: string;
  suite: string;
  depends: string[];
}
interface Body {
  version: 1;
  project: string;
  tree: string;
  snapshot: string;
  owner: string;
  task: string;
  parent: string | null;
  policy: number;
  roots: string[];
  pins: Pin[];
  environment: string;
  toolVersion: string;
}
type Loaded = ReturnType<typeof readManifest>;

function publishRight(ctx: Context, family: string) {
  permit(ctx, "publish");
  expect(ctx.access.publisherFamilies.includes(family), "UNAUTHENTICATED");
}
function edition(ctx: Context, key: string, live = true) {
  const e = required<Edition>(ctx.db, "SELECT * FROM editions WHERE id=?", key);
  expect(e.sha === hash(e.bytes), "UNAVAILABLE");
  if (live)
    expect(!row(ctx.db, "SELECT 1 FROM publications WHERE kind='withdraw' AND edition=?", key), "UNAVAILABLE");
  return e;
}
function head(ctx: Context, family: string) {
  return row<Publication>(
    ctx.db,
    "SELECT * FROM publications WHERE family=? ORDER BY serial DESC LIMIT 1",
    family,
  );
}
function track(ctx: Context, family: string) {
  return required<Publication>(
    ctx.db,
    "SELECT * FROM publications WHERE family=? AND kind='publish' ORDER BY serial DESC LIMIT 1",
    family,
  );
}
function inspect(ctx: Context, key: string) {
  const { bytes, deps, ...rest } = edition(ctx, key, false);
  return {
    ...rest,
    bytes: Buffer.from(bytes).toString("base64"),
    dependencies: JSON.parse(deps),
    published: !!row(ctx.db, "SELECT 1 FROM publications WHERE edition=? AND kind='publish'", key),
    withdrawn: !!row(ctx.db, "SELECT 1 FROM publications WHERE edition=? AND kind='withdraw'", key),
  };
}
function stage(ctx: Context, input: unknown) {
  const e = parse(
    z
      .object({
        family: id,
        base64: z.string().max(128 * 1024),
        dependencies: z.array(id).max(32),
        suite: id,
        media: z.enum(["application/json", "text/plain", "application/octet-stream"]),
      })
      .strict(),
    input,
  );
  publishRight(ctx, e.family);
  const bytes = Buffer.from(e.base64, "base64");
  expect(bytes.toString("base64") === e.base64);
  if (e.media === "application/json") JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  const assigned = new Set([e.family]);
  for (const dep of e.dependencies) {
    const { family } = edition(ctx, dep);
    expect(!assigned.has(family), "MIXED_PINS");
    assigned.add(family);
  }
  const key = uid();
  run(
    ctx.db,
    "INSERT INTO editions VALUES(?,?,?,?,?,?,?,?)",
    key,
    e.family,
    ctx.access.actor,
    bytes,
    hash(bytes),
    canonical(e.dependencies.sort()),
    e.suite,
    e.media,
  );
  return { edition: key, sha: hash(bytes), length: bytes.length };
}

export function watch(ctx: Context, r: Reference) {
  const checked = head(ctx, r.family)?.serial ?? 0;
  if (r.edition && r.basis === "verified") expect(edition(ctx, r.edition).family === r.family, "MIXED_PINS");
  run(
    ctx.db,
    "INSERT INTO watch VALUES(?,?,?,?,?,?,?) ON CONFLICT(task,family,property,basis) DO UPDATE SET edition=excluded.edition",
    r.task,
    r.family,
    r.property,
    r.edition ?? null,
    r.basis,
    checked,
    checked,
  );
}
function matches(ctx: Context, family: string, c: z.infer<typeof change>) {
  const grouped = new Map<string, Watch[]>();
  const selected = new Set([family, ...c.assumptions]);
  // Walk retained contract edges as well as direct declarations.
  const edges = rows<Pick<Edition, "id" | "family" | "deps">>(ctx.db, "SELECT id,family,deps FROM editions");
  const index = new Map(edges.map((e) => [e.id, e.family]));
  for (const f of selected) {
    for (const e of edges) if (JSON.parse(e.deps).some((d: string) => index.get(d) === f)) selected.add(e.family);
  }
  for (const w of rows<Watch>(ctx.db, "SELECT * FROM watch ORDER BY task,family,property")) {
    if (!selected.has(w.family)) continue;
    if (
      w.family === family &&
      c.properties.length &&
      !["opened", "possible", "verified"].includes(w.basis) &&
      !c.properties.includes(w.property)
    )
      continue;
    const set = grouped.get(w.task) ?? [];
    set.push(w);
    grouped.set(w.task, set);
  }
  for (const t of c.tasks) if (!grouped.has(t)) grouped.set(t, []);
  return Array.from(grouped, ([task, reasons]) => {
    const d = duty(ctx, task);
    return {
      task,
      owner: d.lease > ctx.now ? d.owner : null,
      generation: d.generation,
      channel: d.hub ?? task,
      possible: reasons.every((w) => ["opened", "possible"].includes(w.basis)),
      reasons,
      route:
        d.lease <= ctx.now
          ? "unassigned"
          : d.owner === ctx.access.actor
            ? "self"
            : d.hub
              ? "pending_hub"
              : "local",
    };
  });
}

function publish(ctx: Context, op: string, input: unknown) {
  const c = parse(change, input);
  const e = edition(ctx, c.edition);
  publishRight(ctx, e.family);
  const previous = head(ctx, e.family);
  expect((previous?.serial ?? 0) === c.expected, "HEAD_MOVED");
  const stakeholders = matches(ctx, e.family, c);
  if (op === "previewImpact") return { stakeholders, coverage: "known responsibilities only" };
  const kind = op === "withdrawEdition" ? "withdraw" : "publish";
  if (kind === "withdraw")
    expect(row(ctx.db, "SELECT 1 FROM publications WHERE edition=? AND kind='publish'", e.id), "UNAVAILABLE");
  const key = uid();
  run(
    ctx.db,
    "INSERT INTO publications(id,family,serial,edition,kind,producer,at,reason,assumption) VALUES(?,?,?,?,?,?,?,?,?)",
    key,
    e.family,
    c.expected + 1,
    e.id,
    kind,
    ctx.access.actor,
    ctx.now,
    c.reason,
    canonical(c.assumptions),
  );
  const p = required<Publication>(ctx.db, "SELECT * FROM publications WHERE id=?", key);
  if (ctx.access.workspace)
    queueHub(
      ctx,
      ctx.access.actor,
      "recordWorkChange",
      {
        kind: "publication",
        summary: p.id + " " + p.reason,
        contractRefs: [p.family],
        assumptionIds: c.assumptions,
        severity: "advisory",
      },
      p.id,
    );
  return {
    publication: p.id,
    family: p.family,
    serial: p.serial,
    coverage: "known responsibilities only",
    stakeholders: stakeholders.map((s) => ({
      ...s,
      exchange: openExchange(ctx, p, duty(ctx, s.task), s.reasons, c.contact),
      action: s.route === "self" ? "Recheck local work" : "Open the affected channel and request a check",
    })),
  };
}

function check(ctx: Context, task: string) {
  const d = own(ctx, task);
  return rows<Watch>(ctx.db, "SELECT * FROM watch WHERE task=?", task).map((w) => {
    const events = rows<Publication>(
      ctx.db,
      "SELECT * FROM publications WHERE family=? AND serial>? ORDER BY serial",
      w.family,
      w.checked,
    );
    let checked = w.checked;
    const changes = events.map((p) => {
      expect(p.serial === checked + 1, "INCOMPLETE");
      checked = p.serial;
      return {
        change: p.id,
        edition: p.edition,
        kind: p.kind,
        serial: p.serial,
        exchange: openExchange(ctx, p, d, [w]),
      };
    });
    expect(checked === (head(ctx, w.family)?.serial ?? 0), "INCOMPLETE");
    run(
      ctx.db,
      "UPDATE watch SET checked=? WHERE task=? AND family=? AND property=? AND basis=?",
      checked,
      task,
      w.family,
      w.property,
      w.basis,
    );
    return {
      ...w,
      checked,
      changes,
      available: row<Publication>(
        ctx.db,
        "SELECT * FROM publications WHERE family=? AND kind='publish' ORDER BY serial DESC LIMIT 1",
        w.family,
      )?.edition,
    };
  });
}

const plan = z
  .object({
    task: id,
    parent: id.optional(),
    roots: z
      .array(
        z
          .object({
            family: id,
            edition: id.optional(),
            expected: natural.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();
function resolveRun(ctx: Context, input: unknown, commit: boolean) {
  const p = parse(plan, input);
  own(ctx, p.task);
  if (p.parent) expect(readManifest(ctx, p.parent).task === p.task, "FENCED");
  const pins = new Map<string, Pin>();
  const stack = new Set<string>();
  function visit(key: string) {
    expect(stack.size < 64 && pins.size < 256 && !stack.has(key), "MIXED_PINS");
    const e = edition(ctx, key);
    const old = pins.get(e.family);
    if (old) {
      expect(old.edition === e.id, "MIXED_PINS");
      return;
    }
    const pub = required<Publication>(
      ctx.db,
      "SELECT * FROM publications WHERE edition=? AND kind='publish' ORDER BY serial DESC LIMIT 1",
      key,
    );
    const depends: string[] = JSON.parse(e.deps);
    stack.add(key);
    depends.forEach(visit);
    stack.delete(key);
    expect(!pins.has(e.family), "MIXED_PINS");
    pins.set(e.family, {
      family: e.family,
      edition: e.id,
      publication: pub.id,
      serial: pub.serial,
      sha: e.sha,
      suite: e.suite,
      depends,
    });
  }
  for (const r of p.roots) {
    if (commit && !r.edition) expect(r.expected !== undefined);
    if (r.expected !== undefined) expect(head(ctx, r.family)?.serial === r.expected, "HEAD_MOVED");
    const desired = r.edition ?? track(ctx, r.family).edition;
    visit(desired);
    expect(pins.get(r.family)?.edition === desired, "MIXED_PINS");
  }
  const a = ctx.access;
  const body: Body = {
    version: 1,
    project: ctx.project.project,
    tree: a.treeKey,
    snapshot: a.snapshot,
    environment: a.environment,
    toolVersion: a.toolVersion,
    owner: a.actor,
    task: p.task,
    parent: p.parent ?? null,
    policy: ctx.project.epoch,
    roots: p.roots.map((r) => r.family).sort(),
    pins: Array.from(pins.values()).sort((a, b) => a.family.localeCompare(b.family)),
  };
  const serialized = canonical(body);
  const digest = hash(serialized);
  if (!commit) return { body, digest };
  const key = uid();
  run(ctx.db, "INSERT INTO manifests VALUES(?,?,?,?)", key, p.task, digest, serialized);
  return { run: key, digest, body };
}
function readManifest(ctx: Context, key: string) {
  const m = required<Manifest>(ctx.db, "SELECT * FROM manifests WHERE id=?", key);
  expect(m.digest === hash(m.body), "UNAVAILABLE");
  const body: Body = JSON.parse(m.body);
  return { ...m, body };
}

export function activeRun(ctx: Context, key: string, generation: number) {
  const m = readManifest(ctx, key);
  const p = required<Pointer>(ctx.db, "SELECT * FROM active WHERE task=?", m.task);
  expect(p.run === key && p.generation === generation, "FENCED");
  validateManifest(ctx, m);
  return m;
}
function validateManifest(ctx: Context, m: Loaded) {
  const a = ctx.access,
    b = m.body;
  expect(
    b.project === ctx.project.project &&
      b.policy === ctx.project.epoch &&
      b.tree === a.treeKey &&
      b.snapshot === a.snapshot &&
      b.environment === a.environment &&
      b.toolVersion === a.toolVersion,
    "FENCED",
  );
  for (const pin of b.pins) expect(edition(ctx, pin.edition).sha === pin.sha, "FENCED");
}

function adopt(ctx: Context, input: unknown) {
  const p = parse(z.object({ run: id, expected: natural }).strict(), input);
  const m = readManifest(ctx, p.run);
  own(ctx, m.task);
  expect(m.body.owner === ctx.access.actor, "UNAUTHENTICATED");
  validateManifest(ctx, m);
  const prior = row<Pointer>(ctx.db, "SELECT * FROM active WHERE task=?", m.task);
  expect((prior?.generation ?? 0) === p.expected && (prior?.run ?? null) === m.body.parent, "FENCED");
  const old = prior ? readManifest(ctx, prior.run).body : null;
  const changed = new Set<string>();
  if (old) {
    const update = (pin: Pin) => {
      if (
        old.snapshot !== m.body.snapshot ||
        old.environment !== m.body.environment ||
        !old.pins.some((other) => other.edition === pin.edition)
      )
        changed.add(pin.family);
    };
    m.body.pins.forEach(update);
    for (const f of changed) {
      const e = m.body.pins.find((p) => p.family === f);
      for (const pin of m.body.pins) if (e && pin.depends.includes(e.edition)) changed.add(pin.family);
    }
    for (const pin of old.pins) if (!m.body.pins.some((p) => p.family === pin.family)) changed.add(pin.family);
  } else m.body.pins.forEach((p) => changed.add(p.family));
  run(
    ctx.db,
    "INSERT INTO active VALUES(?,?,?) ON CONFLICT(task) DO UPDATE SET run=excluded.run,generation=excluded.generation",
    m.task,
    m.id,
    p.expected + 1,
  );
  for (const pin of m.body.pins)
    watch(ctx, { task: m.task, family: pin.family, property: "pinned", edition: pin.edition, basis: "verified" });
  return {
    run: m.id,
    generation: p.expected + 1,
    recheck: Array.from(changed),
    required: m.body.pins.map((p) => p.edition),
  };
}

function observeConsumption(ctx: Context, input: unknown) {
  const p = parse(
    z.object({ run: id, generation: natural, manifest: digest, edition: id, observed: digest }).strict(),
    input,
  );
  const m = activeRun(ctx, p.run, p.generation);
  own(ctx, m.task);
  expect(
    p.manifest === m.digest && m.body.pins.some((pin) => pin.edition === p.edition && pin.sha === p.observed),
    "MIXED_PINS",
  );
  run(
    ctx.db,
    "INSERT INTO loads VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
    p.run,
    p.generation,
    ctx.access.actor,
    p.edition,
    p.observed,
  );
  return { loaded: p.edition, digest: p.observed };
}

export function trustedFile(ctx: Context, target: string) {
  const a = ctx.access;
  expect(a.controls.includes(target), "UNAVAILABLE");
  const abs = resolve(a.tree, target);
  expect(
    abs.startsWith(a.tree + sep) && realpathSync(abs) === abs && statSync(abs).size <= 8388608,
    "UNAVAILABLE",
  );
  return hash(readFileSync(abs));
}

function coverage(ctx: Context, m: Loaded, generation: number) {
  const d = duty(ctx, m.task);
  expect(d.lease > ctx.now && d.owner === m.body.owner, "FENCED");
  for (const pin of m.body.pins)
    expect(
      row(
        ctx.db,
        "SELECT 1 FROM loads WHERE run=? AND generation=? AND actor=? AND edition=? AND digest=?",
        m.id,
        generation,
        d.owner,
        pin.edition,
        pin.sha,
      ),
      "INCOMPLETE",
    );
  expect(
    !row(
      ctx.db,
      "SELECT 1 FROM exchanges WHERE task=? AND generation=? AND (review IS NULL OR review NOT IN ('addressed','not_applicable'))",
      m.task,
      d.generation,
    ),
    "INCOMPLETE",
  );
  expect(
    !row(
      ctx.db,
      "SELECT 1 FROM drift WHERE task=? AND cleared IS NULL AND family IN (SELECT family FROM watch WHERE task=?)",
      m.task,
      m.task,
    ),
    "INCOMPLETE",
  );
}
const cut = (ctx: Context) =>
  Number(ctx.db.prepare("SELECT coalesce(max(position),0) AS n FROM publications").get()?.n);

function verify(ctx: Context, input: unknown) {
  const p = parse(
    z
      .object({
        run: id,
        generation: natural,
        output: label,
        expected: digest,
        suites: z.array(id),
        governance: z.literal(true),
        impactsClear: z.literal(true),
        target: id,
      })
      .strict(),
    input,
  );
  const m = activeRun(ctx, p.run, p.generation);
  expect(
    m.body.owner !== ctx.access.actor && m.body.pins.every((pin) => p.suites.includes(pin.suite)),
    "INCOMPLETE",
  );
  coverage(ctx, m, p.generation);
  expect(trustedFile(ctx, p.output) === p.expected, "INCOMPLETE");
  const key = uid();
  run(
    ctx.db,
    "INSERT INTO proofs VALUES(?,?,?,?,?,?,?)",
    key,
    p.run,
    p.generation,
    p.expected,
    cut(ctx),
    canonical({ ...p, verifier: ctx.access.key }),
    Math.min(ctx.now + 30000, ctx.access.expires),
  );
  return { proof: key, manifest: m.digest, output: p.expected, target: p.target };
}
function accept(ctx: Context, input: unknown) {
  const p = parse(z.object({ proof: id }).strict(), input);
  const proof = required<Pointer & { digest: string; cut: number; report: string; until: number }>(
    ctx.db,
    "SELECT * FROM proofs WHERE id=?",
    p.proof,
  );
  const report = JSON.parse(proof.report);
  expect(proof.until > ctx.now && proof.cut === cut(ctx) && report.verifier === ctx.access.key, "FENCED");
  const m = activeRun(ctx, proof.run, proof.generation);
  coverage(ctx, m, proof.generation);
  expect(trustedFile(ctx, report.output) === proof.digest, "FENCED");
  expect(!row(ctx.db, "SELECT 1 FROM acceptances WHERE proof=?", p.proof), "KEY_REUSED");
  const receipt = uid();
  run(ctx.db, "INSERT INTO acceptances VALUES(?,?,?)", receipt, p.proof, ctx.now);
  return {
    contractEvidence: {
      acceptance: receipt,
      run: m.id,
      digest: m.digest,
      attempt: proof.generation,
      proof: p.proof,
      target: report.target,
    },
  };
}

export function registry(ctx: Context, op: string, input: unknown): unknown {
  expect(enabled(ctx, "coordination"), "UNSUPPORTED");
  permit(ctx, coordinationOps[op]);
  switch (op) {
    case "assign":
      return assign(ctx, input);
    case "rule":
      return rule(ctx, input);
    case "stageEdition":
      return stage(ctx, input);
    case "publish":
    case "previewImpact":
    case "withdrawEdition":
      return publish(ctx, op, input);
    case "reference": {
      const r = parse(ref, input);
      own(ctx, r.task);
      if (r.basis === "verified") permit(ctx, "execute");
      watch(ctx, r);
      if (ctx.access.workspace) {
        const d = duty(ctx, r.task);
        if (d.hub)
          queueHub(
            ctx,
            ctx.access.actor,
            "declareWorkIntent",
            {
              problemId: d.hub,
              leaseUntil: new Date(d.lease).toISOString(),
              contractRefs: rows<Watch>(ctx.db, "SELECT DISTINCT family FROM watch WHERE task=?", r.task).map(
                (w) => w.family,
              ),
            },
            uid(),
          );
      }
      return r;
    }
    case "checkReferences":
      return check(ctx, parse(z.object({ task: id }).strict(), input).task);
    case "observeSource": {
      const x = parse(z.object({ task: id, family: id, path: label }).strict(), input);
      own(ctx, x.task);
      const sha = trustedFile(ctx, x.path);
      const e = edition(ctx, track(ctx, x.family).edition);
      const prior = row<{ id: string; source: string }>(
        ctx.db,
        "SELECT id,source FROM drift WHERE task=? AND family=? AND cleared IS NULL",
        x.task,
        x.family,
      );
      let exchange: string | undefined;
      if (prior && prior.source !== sha) run(ctx.db, "UPDATE drift SET cleared=? WHERE id=?", ctx.now, prior.id);
      if (sha !== e.sha) {
        const key = prior?.source === sha ? prior.id : uid();
        if (key !== prior?.id)
          run(
            ctx.db,
            "INSERT INTO drift VALUES(?,?,?,?,?,?,?,NULL)",
            key,
            x.task,
            x.family,
            e.id,
            ctx.now,
            sha,
            e.producer,
          );
        const affected = rows<Watch>(ctx.db, "SELECT * FROM watch WHERE task=? AND family=?", x.task, x.family);
        if (affected.length)
          exchange = openExchange(
            ctx,
            {
              id: key,
              family: e.family,
              edition: e.id,
              kind: "drift",
              producer: e.producer,
              position: 0,
              serial: 0,
              at: ctx.now,
              reason: "Unpublished source drift",
            },
            duty(ctx, x.task),
            affected,
          );
      } else if (prior) run(ctx.db, "UPDATE drift SET cleared=? WHERE id=?", ctx.now, prior.id);
      return { drift: sha !== e.sha, exchange, observed: sha, expected: e.sha, coverage: "latest bytes only" };
    }
    case "inspect":
      return inspect(ctx, parse(z.object({ edition: id }).strict(), input).edition);
    case "compare": {
      const p = parse(z.object({ from: id, to: id }).strict(), input);
      const from = inspect(ctx, p.from),
        to = inspect(ctx, p.to);
      return { from, to, identical: from.sha === to.sha, compatibility: "untested" };
    }
    case "seal":
    case "resolve":
      return resolveRun(ctx, input, op === "seal");
    case "manifest":
      return readManifest(ctx, parse(z.object({ run: id }).strict(), input).run);
    case "adopt":
      return adopt(ctx, input);
    case "attestConsumption":
      return observeConsumption(ctx, input);
    case "verifyOutput":
      return verify(ctx, input);
    case "commitAcceptance":
      return accept(ctx, input);
    case "inbox":
      return inbox(ctx);
    case "channel":
      return channel(ctx, input);
    case "reply":
      return reply(ctx, input);
    case "pings":
      return dispatch(ctx, () => true);
    case "received": {
      const p = parse(z.object({ ping: id }).strict(), input);
      expect(
        run(
          ctx.db,
          "UPDATE messages SET delivered=coalesce(delivered,?) WHERE target=? AND id IN (SELECT message FROM pings WHERE id=? AND state='sent')",
          ctx.now,
          ctx.access.actor,
          p.ping,
        ).changes,
        "UNAVAILABLE",
      );
      return { received: p.ping };
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
}
