/**
 * One transaction authority per project. Registry grants deliberately cover
 * ONE collaboration audience. Never query personal history to find consumers.
 * Registry v1 supports one release track and exact UTF-8 artifacts.
 */
import { z } from "zod";
import {
  type Context,
  allow,
  canonical,
  count,
  fingerprint,
  hash,
  id,
  one,
  once,
  requireThat,
  uid,
  word,
  transact,
} from "./authority.js";
import { assigned, current, writeMessage, type Message } from "./channel.js";

const ids = z.array(id).max(64);
const bytes = z
  .string()
  .max(65536)
  .refine((s) => Buffer.from(s).toString() === s);
const stage = z
  .object({
    family: id,
    content: bytes,
    suite: id,
    description: word,
    dependencies: ids.default([]),
    assumptions: ids.default([]),
    senderModules: ids.default([]),
  })
  .strict();
const xref = z
  .object({
    task: id,
    family: id,
    edition: id.optional(),
    property: word,
    relation: z.enum(["opened", "cited", "required", "assumption", "output", "decision"]),
    basis: id.optional(),
  })
  .strict();
const proposed = z
  .object({
    edition: id,
    change: id,
    reason: word,
    expected: count,
    extra: ids.default([]),
    severity: z.enum(["advisory", "blocking"]).default("advisory"),
    contact: word.optional(),
  })
  .strict();
const seal = z
  .object({
    task: id,
    roots: z
      .array(z.object({ family: id, edition: id.optional(), expected: count.optional() }).strict())
      .min(1)
      .max(64),
    parent: id.optional(),
    source: id,
    environment: id,
    checks: id,
  })
  .strict();
const execution = z.object({ task: id, run: id, attempt: count, manifest: id }).strict();
const proof = execution.extend({
  output: bytes,
  checks: id,
  target: id,
  verified: z.literal(true),
  observed: ids,
  decisionsCurrent: z.literal(true),
  impactsClear: z.literal(true),
  approvedEditions: ids,
});
const digest = id.refine((s) => /^[0-9a-f]{64}$/.test(s));
type Edition = z.output<typeof stage> & { id: string; digest: string; length: number; issuer: string };
type Xref = z.output<typeof xref> & { at: number; from: number; run?: string };
type Change = {
  id: string;
  family: string;
  edition: string;
  issuer: string;
  serial: number;
  position: number;
  at: number;
  observer?: string;
  source?: string;
  observed?: string;
  kind: "publication" | "withdrawal" | "drift" | "correction";
  reason: string;
  severity: string;
  extra: string[];
  proposal?: string;
};
type Exchange = {
  id: string;
  change: string;
  task: string;
  producer: string;
  reasons: string[];
  possible: boolean;
  owner?: string;
  generation?: number;
  opening?: string;
  authored?: number;
  assessment?: string;
  route: string;
};
type Manifest = {
  run: string;
  task: string;
  source: string;
  environment: string;
  parent?: string;
  checks: string;
  project: string;
  pins: { family: string; edition: string; digest: string; publication: string; suite: string }[];
  cut: number;
  owner: string;
  tree: string;
  digest: string;
};
type Active = { run: string; attempt: number; assignee: number };
type Proof = {
  id: string;
  output: string;
  run: string;
  manifest: string;
  attempt: number;
  epoch: number;
  cut: number;
  verifier: string;
  target: string;
  at: number;
  expires: number;
  accepted?: number;
};
type Registry = {
  families: Record<string, { owner: string; head?: string; serial: number }>;
  editions: Record<string, Edition>;
  published: Record<string, string>;
  withdrawn: Record<string, string>;
  xrefs: Xref[];
  changes: Change[];
  exchanges: Exchange[];
  proposals: Record<string, z.output<typeof proposed>>;
  runs: Record<string, Manifest>;
  active: Record<string, Active>;
  history: Active[];
  loads: { run: string; edition: string; digest: string; attempt: number; actor: string; at: number }[];
  proofs: Proof[];
  cursors: Record<string, { checked: number; reviewed: number; generation: number }>;
  drifts: Record<string, string>;
};
function load(ctx: Context): Registry {
  const saved = one<{ snapshot: string }>(ctx.db, "SELECT snapshot FROM registry WHERE slot=1");
  return saved
    ? JSON.parse(saved.snapshot)
    : {
        families: {},
        editions: {},
        published: {},
        withdrawn: {},
        xrefs: [],
        changes: [],
        exchanges: [],
        proposals: {},
        runs: {},
        active: {},
        history: [],
        loads: [],
        proofs: [],
        cursors: {},
        drifts: {},
      };
}
function save(ctx: Context, r: Registry) {
  ctx.db
    .prepare("INSERT INTO registry VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET snapshot=excluded.snapshot")
    .run(canonical(r));
}
function get<T>(table: Record<string, T>, key: string) {
  requireThat(Object.hasOwn(table, key), "UNAVAILABLE");
  return table[key];
}
function edition(r: Registry, key: string, live = false) {
  const e = get(r.editions, key);
  requireThat(hash(e.content) === e.digest && Buffer.byteLength(e.content) === e.length, "UNAVAILABLE");
  if (live) requireThat(r.published[key] && !r.withdrawn[key], "WITHDRAWN");
  return e;
}
function publisher(ctx: Context, r: Registry, family: string) {
  allow(ctx, "publisher");
  const f = get(r.families, family);
  requireThat(f.owner === ctx.grant.actor, "UNAUTHORIZED");
  return f;
}
function own(ctx: Context, task: string) {
  const a = current(ctx, task);
  requireThat(ctx.grant.actor === a.owner && (!ctx.grant.task || task === ctx.grant.task), "UNAUTHORIZED");
  return a;
}

function stakeholders(r: Registry, e: Edition, extra: string[], prior?: Edition) {
  const matches = new Map<string, { task: string; reasons: string[]; possible: boolean }>();
  const add = (task: string, reason: string, possible: boolean) => {
    const row = matches.get(task) ?? { task, reasons: [], possible: true };
    if (!row.reasons.includes(reason)) row.reasons.push(reason);
    row.possible &&= possible;
    matches.set(task, row);
  };
  const assumptions = new Set([...e.assumptions, ...(prior?.assumptions ?? [])]);
  for (const x of r.xrefs) {
    if (x.family === e.family || (x.relation === "assumption" && assumptions.has(x.family))) {
      add(
        x.task,
        x.relation + " " + x.family + " " + (x.edition ?? "unversioned") + " — " + x.property,
        x.relation === "opened" || x.relation === "cited",
      );
    }
  }
  for (const task of extra) add(task, "Added by producer", true);
  return [...matches.values()];
}

function route(ctx: Context, r: Registry, c: Change, x: Exchange, personal?: string) {
  const a = assigned(ctx, x.task);
  if (!a || a.expires <= ctx.now) {
    x.route = "unassigned";
    return;
  }
  if (a.owner === x.producer) {
    x.route = "self_check";
    x.owner = a.owner;
    x.generation = a.generation;
    return;
  }
  const previous = x.generation;
  if (previous !== a.generation) {
    x.generation = a.generation;
    x.owner = a.owner;
    delete x.assessment;
    if (previous) {
      delete x.authored;
      const transfer = one<Message>(
        ctx.db,
        "SELECT * FROM messages WHERE exchange=? AND generation=? AND recipient=? AND retired=0 ORDER BY position DESC",
        x.id,
        a.generation,
        a.owner,
      );
      x.opening = transfer?.message;
    }
  }
  if (!x.opening || personal) {
    const e = edition(r, c.edition);
    const notice =
      (x.possible ? "Possible dependency" : "Dependency") +
      " in " +
      x.task +
      ". " +
      c.kind +
      " " +
      c.family +
      " " +
      e.id +
      ". " +
      c.reason +
      ". " +
      x.reasons.join(", ").slice(0, 1200) +
      ". Review the pinned version.";
    const body = personal ? personal + "\n" + notice : "Workspace notice. " + notice;
    const previousRequest = x.opening
      ? one<Message>(ctx.db, "SELECT * FROM messages WHERE message=?", x.opening)
      : undefined;
    // A delayed opening is attributable outreach but never restarts a reminder.
    const mid = writeMessage(
      ctx,
      a,
      personal ? x.producer : "workspace",
      a.owner,
      body,
      !previousRequest,
      x.id,
      x.opening,
    );
    if (!previousRequest && c.observer && c.observer !== x.producer) {
      writeMessage(
        ctx,
        a,
        "workspace",
        x.producer,
        "A tracked source changed. Contact the consumer. " + notice,
        false,
        x.id,
        mid,
        e.senderModules,
      );
    }
    x.opening ??= mid;
    if (personal) x.authored ??= ctx.now;
  }
  x.route = "channel";
}
function materialize(ctx: Context, r: Registry, c: Change, personal?: string) {
  const e = edition(r, c.edition);
  const previous = r.changes
    .filter((v) => v.position < c.position && v.family === c.family && v.kind === "publication")
    .at(-1);
  const targets = stakeholders(r, e, c.extra, previous ? edition(r, previous.edition) : undefined);
  for (const t of targets) {
    let x = r.exchanges.find((v) => v.task === t.task && v.change === c.id);
    if (!x) {
      x = { ...t, id: uid(), change: c.id, producer: c.issuer, route: "unassigned" };
      r.exchanges.push(x);
      ctx.db
        .prepare("INSERT INTO controls VALUES(?,'route',?,?)")
        .run(x.id, canonical({ producer: x.producer, senderModules: e.senderModules }), ctx.now);
    }
    route(ctx, r, c, x, personal);
  }
  return r.exchanges
    .filter((x) => x.change === c.id)
    .map((x) => ({
      ...x,
      delayMs: x.authored === undefined ? null : x.authored - c.at,
      next: x.authored === undefined ? "contact" : "readThread",
    }));
}
function record(ctx: Context, r: Registry, c: Change, personal?: string) {
  requireThat(!r.changes.some((v) => v.id === c.id), "KEY_REUSED");
  r.changes.push(c);
  return {
    change: c,
    stakeholders: materialize(ctx, r, c, personal),
    coverage: "declared and observed dependencies only",
  };
}

function resolvePins(r: Registry, roots: z.output<typeof seal>["roots"]) {
  const seen = new Map<string, string>(),
    stack = new Set<string>();
  function visit(key: string) {
    const e = edition(r, key, true);
    requireThat(!stack.has(key) && (!seen.has(e.family) || seen.get(e.family) === key), "MIXED_PINS");
    if (seen.has(e.family)) return;
    stack.add(key);
    seen.set(e.family, key);
    requireThat(stack.size <= 32 && seen.size <= 128, "LIMIT");
    for (const dep of e.dependencies) visit(dep);
    stack.delete(key);
  }
  for (const root of roots) {
    const f = get(r.families, root.family);
    if (!root.edition) requireThat(root.expected === f.serial, "HEAD_MOVED");
    const key = root.edition ?? f.head;
    requireThat(key && edition(r, key).family === root.family, "MIXED_PINS");
    visit(key);
  }
  return [...seen]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([family, key]) => {
      const e = edition(r, key);
      return { family, edition: key, digest: e.digest, publication: r.published[key], suite: e.suite };
    });
}

function live(ctx: Context, r: Registry, input: z.output<typeof execution>) {
  const { task, run, manifest, attempt } = input;
  const active = get(r.active, task),
    m = get(r.runs, run);
  requireThat(
    active.run === run &&
      active.attempt === attempt &&
      active.assignee === current(ctx, task).generation &&
      m.digest === manifest &&
      m.task === task &&
      (!ctx.grant.run || ctx.grant.run === run),
    "FENCED",
  );
  for (const pin of m.pins) requireThat(edition(r, pin.edition, true).digest === pin.digest, "UNAVAILABLE");
  return m;
}
export function activeScope(ctx: Context) {
  const { run, task, scope } = ctx.grant;
  if (!scope) return;
  if (!run) return scope;
  if (!task) return;
  try {
    const r = load(ctx);
    const a = get(r.active, task),
      m = get(r.runs, run);
    live(ctx, r, { task, run, attempt: a.attempt, manifest: m.digest });
    if (m.owner !== ctx.grant.actor || m.tree !== fingerprint(ctx.grant.tree)) return;
    if (
      m.pins.some(
        (pin) => !r.loads.some((l) => l.run === run && l.attempt === a.attempt && l.edition === pin.edition),
      )
    )
      return;
    return fingerprint([scope, m.digest, a.attempt]);
  } catch {
    /* Fenced runs cannot steer retrieval. */
  }
}

function operate(ctx: Context, r: Registry, op: string, params: unknown) {
  const actor = ctx.grant.actor;
  switch (op) {
    case "stageEdition": {
      allow(ctx, "publisher");
      const p = stage.parse(params);
      if (!r.families[p.family]) r.families[p.family] = { owner: actor, serial: 0 };
      publisher(ctx, r, p.family);
      for (const dependency of p.dependencies) edition(r, dependency, true);
      const e = {
        ...p,
        id: uid(),
        digest: hash(p.content),
        length: Buffer.byteLength(p.content),
        issuer: actor,
      };
      r.editions[e.id] = e;
      return { edition: e.id, digest: e.digest, length: e.length };
    }
    case "xref": {
      const x = xref.parse(params);
      own(ctx, x.task);
      if (x.edition) requireThat(edition(r, x.edition, true).family === x.family, "MIXED_PINS");
      if (x.relation === "required") requireThat(x.edition);
      r.xrefs.push({ ...x, at: ctx.now, from: r.changes.length });
      return { recorded: true };
    }
    case "previewImpact":
    case "advance":
    case "publish": {
      const p = proposed.parse(params);
      const e = edition(r, p.edition),
        f = publisher(ctx, r, e.family);
      requireThat(f.serial === p.expected && !r.withdrawn[e.id], "HEAD_MOVED");
      const previous = f.head ? edition(r, f.head) : undefined;
      if (op === "previewImpact")
        return stakeholders(r, e, p.extra, previous).map((s) => ({
          ...s,
          owner: assigned(ctx, s.task)?.owner,
        }));
      for (const dep of e.dependencies) edition(r, dep, true);
      const c: Change = {
        id: p.change,
        family: e.family,
        edition: e.id,
        issuer: actor,
        serial: f.serial + 1,
        position: r.changes.length + 1,
        at: ctx.now,
        kind: "publication",
        reason: p.reason,
        extra: p.extra,
        severity: p.severity,
      };
      if (op === "advance") {
        requireThat(
          p.contact && !r.proposals[p.change] && !r.changes.some((v) => v.id === c.id),
          "KEY_REUSED",
        );
        r.proposals[p.change] = p;
        return materialize(ctx, r, { ...c, reason: "Proposed only. " + c.reason }, p.contact);
      }
      const proposal = r.proposals[p.change];
      if (proposal)
        requireThat(
          fingerprint({ ...proposal, contact: null }) === fingerprint({ ...p, contact: null }),
          "KEY_REUSED",
        );
      f.head = e.id;
      f.serial = c.serial;
      r.published[e.id] = p.change;
      return record(ctx, r, c, p.contact);
    }
    case "withdraw":
    case "observeSource":
    case "correction": {
      const p = z
        .object({
          edition: id,
          reason: word,
          observed: digest.optional(),
          source: id.optional(),
          policyEpoch: count.optional(),
        })
        .strict()
        .parse(params);
      const e = edition(r, p.edition),
        f = get(r.families, e.family);
      if (op === "observeSource") {
        allow(ctx, "runner");
        requireThat(p.observed && p.source && f.head === e.id, "HEAD_MOVED");
        if (p.policyEpoch !== undefined)
          requireThat(
            p.policyEpoch === ctx.epoch && ctx.policy.trackedSources[p.source]?.family === e.family,
            "FENCED",
          );
        const key = fingerprint([p.source, e.id, ctx.grant.tree]);
        const old = r.drifts[key] ?? e.digest;
        r.drifts[key] = p.observed;
        if (old === p.observed) return { changed: false, coverage: "latest sample only" };
      } else publisher(ctx, r, e.family);
      const change = uid();
      if (op === "withdraw") {
        requireThat(!r.withdrawn[e.id], "WITHDRAWN");
        r.withdrawn[e.id] = change;
      }
      return record(ctx, r, {
        id: change,
        family: e.family,
        edition: e.id,
        issuer: f.owner,
        serial: ++f.serial,
        position: r.changes.length + 1,
        at: ctx.now,
        kind: op === "withdraw" ? "withdrawal" : op === "correction" ? "correction" : "drift",
        ...(op === "observeSource" ? { observer: actor, source: p.source, observed: p.observed } : {}),
        reason: p.reason,
        extra: [],
        severity: "blocking",
      });
    }
    case "contact": {
      const p = z.object({ exchange: id, body: word }).strict().parse(params);
      const x = r.exchanges.find((v) => v.id === p.exchange);
      const c = r.changes.find((v) => v.id === x?.change);
      requireThat(x && c && x.producer === actor, "UNAVAILABLE");
      publisher(ctx, r, c.family);
      route(ctx, r, c, x, p.body);
      return { ...x, delayMs: x.authored === undefined ? null : x.authored - c.at };
    }
    case "review": {
      const p = z.object({ exchange: id, generation: count, reason: word }).strict().parse(params);
      const x = r.exchanges.find((v) => v.id === p.exchange);
      requireThat(
        x && own(ctx, x.task).generation === p.generation && p.generation === x.generation,
        "FENCED",
      );
      x.assessment = p.reason;
      return { reviewed: p.exchange };
    }
    case "checkReferences": {
      const { task } = z.object({ task: id }).strict().parse(params);
      const a = own(ctx, task);
      const cursor =
        r.cursors[task]?.generation === a.generation
          ? r.cursors[task]
          : { checked: 0, reviewed: 0, generation: a.generation };
      const items = [];
      for (const c of r.changes) {
        const x = r.exchanges.find((v) => v.task === task && v.change === c.id);
        if (x) {
          route(ctx, r, c, x);
          if (!x.assessment || c.position > cursor.checked)
            items.push({ change: c, exchange: x, available: r.families[c.family].head });
        }
        if (c.position === cursor.reviewed + 1 && (!x || x.assessment)) cursor.reviewed++;
      }
      cursor.checked = r.changes.length;
      r.cursors[task] = cursor;
      const active = r.active[task];
      const loaded = active
        ? r.loads.filter((l) => l.run === active.run && l.attempt === active.attempt)
        : [];
      const available = active
        ? get(r.runs, active.run).pins.map((pin) => ({
            family: pin.family,
            pinned: pin.edition,
            head: get(r.families, pin.family).head,
            withdrawn: !!r.withdrawn[pin.edition],
            loaded: loaded.some((l) => l.edition === pin.edition),
            serial: get(r.families, pin.family).serial,
          }))
        : [];
      return {
        items,
        ...cursor,
        assignment: a.generation,
        active,
        loaded,
        available,
        coverage: "registry and submitted samples",
      };
    }
    case "inspect": {
      const p = z.object({ edition: id }).strict().parse(params);
      return {
        edition: edition(r, p.edition),
        withdrawn: !!r.withdrawn[p.edition],
        publication: r.published[p.edition],
      };
    }
    case "compare": {
      const { before, after } = z.object({ before: id, after: id }).strict().parse(params);
      const left = edition(r, before),
        right = edition(r, after);
      const closure = (e: Edition) => {
        const keys = new Set(e.dependencies);
        for (const key of keys) for (const child of edition(r, key).dependencies) keys.add(child);
        return [...keys].sort();
      };
      const difference = (a: string[], b: string[]) => ({
        added: b.filter((i) => !a.includes(i)),
        removed: a.filter((i) => !b.includes(i)),
      });
      return {
        before: left,
        after: right,
        compatibility: "unknown",
        reverseCompatibility: "unknown",
        dependencies: difference(closure(left), closure(right)),
        assumptions: difference(left.assumptions, right.assumptions),
        suiteChanged: left.suite !== right.suite,
        contentChanged: left.digest !== right.digest,
        usage: stakeholders(r, right, [], left),
      };
    }
    case "resolve":
    case "seal": {
      const p = seal.parse(params);
      own(ctx, p.task);
      const pins = resolvePins(r, p.roots);
      if (op === "resolve") return { pins };
      if (p.parent) requireThat(get(r.runs, p.parent).task === p.task);
      const fields = {
        run: uid(),
        owner: actor,
        task: p.task,
        source: p.source,
        environment: p.environment,
        checks: p.checks,
        project: ctx.project.id,
        tree: fingerprint(ctx.grant.tree),
        parent: p.parent,
        pins,
        cut: r.changes.length,
      };
      const m = { ...fields, digest: fingerprint(fields) };
      r.runs[m.run] = m;
      for (const pin of pins)
        r.xrefs.push({
          task: p.task,
          run: m.run,
          family: pin.family,
          edition: pin.edition,
          relation: "required",
          property: "Sealed run dependency",
          at: ctx.now,
          from: m.cut,
        });
      return m;
    }
    case "adopt": {
      const { run, expected } = z.object({ run: id, expected: count }).strict().parse(params);
      const m = get(r.runs, run);
      const a = own(ctx, m.task),
        old = r.active[m.task];
      requireThat(
        m.owner === actor &&
          m.tree === fingerprint(ctx.grant.tree) &&
          (old?.attempt ?? 0) === expected &&
          m.parent === old?.run,
        "FENCED",
      );
      for (const pin of m.pins) edition(r, pin.edition, true);
      const active = { run, attempt: expected + 1, assignee: a.generation };
      r.active[m.task] = active;
      r.history.push(active);
      return { ...active, requiresDelivery: m.pins.map((p) => p.edition) };
    }
    case "attestConsumption": {
      allow(ctx, "runner");
      const p = execution.extend({ edition: id, content: bytes }).parse(params);
      const m = live(ctx, r, p);
      requireThat(
        m.tree === fingerprint(ctx.grant.tree) &&
          m.pins.some((pin) => pin.edition === p.edition && pin.digest === hash(p.content)),
        "MIXED_PINS",
      );
      r.loads.push({
        actor,
        edition: p.edition,
        run: m.run,
        attempt: p.attempt,
        digest: hash(p.content),
        at: ctx.now,
      });
      return { loaded: p.edition, manifest: m.digest };
    }
    case "verifyOutput": {
      allow(ctx, "verifier");
      const p = proof.parse(params);
      const m = live(ctx, r, p);
      const actual = m.pins.map((pin) => pin.edition).sort();
      requireThat(
        actor !== m.owner &&
          p.checks === m.checks &&
          fingerprint(actual) === fingerprint(p.observed.sort()) &&
          actual.every(
            (e) =>
              p.approvedEditions.includes(e) &&
              r.loads.some((l) => l.run === p.run && l.edition === e && l.attempt === p.attempt),
          ),
        "INCOMPLETE",
      );
      const verified = {
        id: uid(),
        output: hash(p.output),
        run: p.run,
        manifest: m.digest,
        attempt: p.attempt,
        epoch: ctx.epoch,
        cut: r.changes.length,
        verifier: actor,
        target: p.target,
        at: ctx.now,
        expires: Math.min(ctx.now + 30000, ctx.grant.expires),
      };
      r.proofs.push(verified);
      return verified;
    }
    case "commitAcceptance": {
      allow(ctx, "verifier");
      const p = execution
        .extend({
          proof: id,
          output: bytes,
          target: id,
          decisionsCurrent: z.literal(true),
          impactsClear: z.literal(true),
        })
        .parse(params);
      const m = live(ctx, r, p);
      const receipt = r.proofs.find((v) => v.id === p.proof);
      requireThat(
        receipt &&
          receipt.verifier === actor &&
          receipt.attempt === p.attempt &&
          receipt.run === p.run &&
          receipt.target === p.target &&
          receipt.output === hash(p.output) &&
          receipt.expires > ctx.clock() &&
          receipt.epoch === ctx.epoch &&
          receipt.cut === r.changes.length &&
          !receipt.accepted,
        "FENCED",
      );
      requireThat(
        !r.exchanges.some(
          (x) =>
            x.task === m.task &&
            !x.assessment &&
            r.changes.some((c) => c.id === x.change && c.severity === "blocking"),
        ),
        "INCOMPLETE",
      );
      receipt.accepted = ctx.now;
      return { contractEvidence: receipt };
    }
    case "status": {
      const p = z.object({ task: id }).strict().parse(params);
      return {
        active: r.active[p.task],
        history: r.history.filter((v) => get(r.runs, v.run).task === p.task),
        exchanges: r.exchanges
          .filter((x) => x.task === p.task)
          .map((x) => ({
            ...x,
            elapsedMs:
              x.authored === undefined
                ? null
                : x.authored - (r.changes.find((c) => c.id === x.change)?.at ?? x.authored),
          })),
      };
    }
    default:
      throw new Error("Unsupported registry operation");
  }
}
export const registryReads = ["previewImpact", "inspect", "compare", "resolve", "status"];
export function registry(file: string, op: string, params: unknown, key?: string, clock = Date.now): unknown {
  return transact(
    file,
    "coordinate",
    (ctx) => {
      const r = load(ctx);
      if (registryReads.includes(op)) return operate(ctx, r, op, params);
      return once(ctx, id.parse(key), { op, params }, () => {
        const result = operate(ctx, r, op, params);
        save(ctx, r);
        return result;
      });
    },
    clock,
  );
}
