import { z } from "zod";
import {
  canonical, check, digest, execute, hash, id, integer, once, requirePermission,
  resource, row, text, uid, type Permission, type Session,
} from "./core.js";
import {
  assignWork, discover, getWork, inbox, listReviews, matches, recordReference,
  reference, send, signals, type Change, type Exchanges,
} from "./exchange.js";

export interface Pin { family: string; edition: string; digest: string }
interface Edition extends Pin {
  body: string; depends: Pin[]; suite: string; author: string; property: string;
}
interface Run {
  id: string; work: string; parent?: string; tree: string; environment: string;
  roots: string[]; pins: Pin[]; digest: string; at: number; serial: number; owner: string;
}
interface Consumption {
  run: string; actor: string; generation: number; assignment: number; pin: Pin; at: number;
}
interface Receipt {
  id: string; run: string; generation: number; output: string; suite: string;
  manifest: string; serial: number; target: string; at: number; expires: number; verifier: string;
  grant: string; assignment: number; publicationCut: string;
}
export interface Registry extends Exchanges {
  version: 1; editions: Edition[]; runs: Run[];
  pointers: Array<{ work: string; generation: number; run: string; at: number }>;
  consumed: Consumption[]; receipts: Receipt[]; accepted: Array<{ proof: string; at: number }>;
  probes: Array<{ family: string; observed: string }>;
}

export function readRegistry(s: Session): Registry {
  s.db.exec("CREATE TABLE IF NOT EXISTS registry(id INTEGER PRIMARY KEY, state TEXT)");
  const result = row<{ state: string }>(s.db, "SELECT state FROM registry WHERE id=1");
  if (result) {
    const registry: Registry = JSON.parse(result.state);
    check(registry.version === 1, "FENCED");
    return registry;
  }
  return {
    version: 1, editions: [], runs: [], pointers: [], consumed: [], receipts: [], accepted: [], probes: [],
    works: [], references: [], reviews: [], messages: [], changes: [], pings: [],
  };
}

export function saveRegistry(s: Session, registry: Registry) {
  execute(s.db, "INSERT INTO registry VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state",
    JSON.stringify(registry));
}

const pin = z.object({ family: resource, edition: id, digest }).strict();
const selected = pin.omit({ digest: true });
const edition = pin.extend({ body: z.string().max(256_000), depends: z.array(pin).max(64),
  suite: id, property: text }).strict();
const publication = selected.extend({
  expected: integer, summary: text, property: text.optional(), assumptions: z.array(id).max(64).default([]),
  added: z.array(id).max(64).default([]), evidence: id.optional(), scopes: z.array(resource).max(64).default([]),
  opening: text.optional(), proposal: id.optional(),
}).strict();
const seal = z.object({
  work: id, parent: id.optional(), tree: digest, environment: id,
  roots: z.array(z.object({ family: resource, edition: id.optional(), expected: integer }).strict()).min(1).max(64),
}).strict();
const attempt = z.object({ run: id, generation: integer, manifest: digest }).strict();
const proof = attempt.extend({
  output: digest, target: id, suite: id, allowed: z.array(pin).min(1).max(64),
  passed: z.literal(true), governanceCurrent: z.literal(true), impactsClear: z.literal(true),
  coverageComplete: z.literal(true),
}).strict();

function findEdition(r: Registry, ref: Pick<Pin, "family" | "edition">) {
  const e = r.editions.find(x => x.family === ref.family && x.edition === ref.edition);
  check(e && hash(e.body) === e.digest, "UNAVAILABLE");
  return e;
}

function history(r: Registry, family: string) { return r.changes.filter(c => c.family === family && !c.proposal); }
function publicationCut(r: Registry) {
  // Publication can replace an advance notice in place. Length alone cannot
  // fence that change. A downstream transport receipt changes no contract.
  return hash(canonical(r.changes.map(c => [c.id, c.kind, c.serial, Boolean(c.proposal), c.edition])));
}
function head(r: Registry, family: string) {
  return history(r, family).filter(c => c.kind === "publish").at(-1);
}
function eligible(r: Registry, ref: Pin) {
  const e = findEdition(r, ref);
  check(ref.digest === e.digest, "MIXED_PINS");
  const changes = history(r, ref.family).filter(c => c.edition === ref.edition);
  check(changes.some(c => c.kind === "publish") && !changes.some(c => c.kind === "withdraw"), "WITHHELD");
  return e;
}
function selectPin(e: Pin): Pin { return { family: e.family, edition: e.edition, digest: e.digest }; }

function resolve(r: Registry, selectedRoots: z.infer<typeof seal>["roots"]) {
  const pins = new Map<string, Pin>();
  const resolving = new Set<string>();
  function add(ref: Pin) {
    check(!resolving.has(ref.family), "MIXED_PINS");
    const old = pins.get(ref.family);
    if (old) {
      check(old.edition === ref.edition && old.digest === ref.digest, "MIXED_PINS");
      return;
    }
    check(pins.size < 64, "LIMIT");
    const e = eligible(r, ref);
    resolving.add(ref.family);
    pins.set(ref.family, selectPin(e));
    for (const dependency of e.depends) add(dependency);
    resolving.delete(ref.family);
  }
  for (const root of selectedRoots) {
    check(history(r, root.family).length === root.expected, "HEAD_MOVED");
    const name = root.edition ?? head(r, root.family)?.edition;
    check(name, "UNAVAILABLE");
    add(findEdition(r, { family: root.family, edition: name }));
  }
  return [...pins.values()].sort((a, b) => a.family.localeCompare(b.family));
}

function sealRun(s: Session, r: Registry, raw: unknown) {
  const a = seal.parse(raw);
  const work = getWork(r, a.work);
  check(work.owner === s.binding.actor, "UNAVAILABLE");
  const pins = resolve(r, a.roots);
  if (a.parent) check(r.runs.some(x => x.id === a.parent && x.work === work.work), "FENCED");
  const fields = { id: uid(), work: work.work, parent: a.parent, pins, tree: a.tree, environment: a.environment,
    roots: a.roots.map(x => x.family), serial: r.changes.length, at: s.now, owner: s.binding.actor };
  const run = { ...fields, digest: hash(canonical([s.project.project, fields])) };
  r.runs.push(run);
  const current = r.pointers.filter(p => p.work === a.work).at(-1);
  if (!current && !a.parent) r.pointers.push({ work: a.work, generation: 1, run: run.id, at: s.now });
  else check(a.parent && current?.run === a.parent, "FENCED");
  for (const p of pins) recordReference(s, r, { ...selectPin(p), work: work.work,
    property: findEdition(r, p).property, kind: "intent", evidence: run.id });
  return run;
}

function findRun(r: Registry, name: string) {
  const run = r.runs.find(x => x.id === name);
  check(run, "UNAVAILABLE");
  return run;
}

function live(r: Registry, a: z.infer<typeof attempt>) {
  const run = findRun(r, a.run);
  const pointer = r.pointers.filter(p => p.work === run.work).at(-1);
  check(pointer?.generation === a.generation && pointer.run === run.id && run.digest === a.manifest, "FENCED");
  for (const p of run.pins) {
    eligible(r, p);
    const probe = r.probes.find(v => v.family === p.family);
    if (probe && head(r, p.family)?.edition === p.edition) check(probe.observed === p.digest, "WITHHELD");
  }
  return run;
}

export function approvedContext(s: Session) {
  const b = s.binding;
  if (!b.run || !b.snapshot || !b.environment || !b.task || !b.toolVersion) return;
  const r = readRegistry(s);
  const run = r.runs.find(x => x.id === b.run);
  if (run?.tree !== b.snapshot || run.environment !== b.environment || run.work !== b.task) return;
  const pointer = r.pointers.filter(p => p.work === run.work).at(-1);
  if (!pointer || pointer.run !== run.id || getWork(r, run.work).owner !== b.actor) return;
  try { live(r, { run: run.id, generation: pointer.generation, manifest: run.digest }); }
  catch { return; } // historical access survives a lost live constraint
  if (!consumed(r, run, pointer.generation, b.actor)) return;
  return { run, generation: pointer.generation };
}

function consumed(r: Registry, run: Run, generation: number, actor: string) {
  const assignment = getWork(r, run.work).generation;
  return run.pins.every(p => r.consumed.some(c => c.run === run.id && c.generation === generation &&
    c.assignment === assignment && actor === c.actor && canonical(p) === canonical(c.pin)));
}

function act(s: Session, r: Registry, op: string, raw: unknown): unknown {
  const actor = s.binding.actor;
  switch (op) {
    case "assign": return assignWork(s, r, raw);
    case "reference": {
      const a = reference.parse(raw);
      findEdition(r, a);
      return recordReference(s, r, a);
    }
    case "send": return send(s, r, raw);
    case "signals": {
      const sent = signals(s, r);
      for (const item of sent) r.pings.find(x => x.id === item.id)!.delivered = s.now;
      return sent;
    }
    case "stageEdition": {
      const a = edition.parse(raw);
      check(hash(a.body) === a.digest);
      check(!r.editions.some(e => e.family === a.family && e.author !== actor), "UNAVAILABLE");
      check(!r.editions.some(e => e.family === a.family && e.edition === a.edition), "KEY_REUSED");
      for (const p of a.depends) eligible(r, p);
      r.editions.push({ ...a, author: actor });
      return selectPin(a);
    }
    case "propose":
    case "publish":
    case "withdrawEdition":
    case "correct": {
      const { proposal, ...a } = publication.parse(raw);
      check(op === "publish" || !proposal);
      check(op !== "propose" || a.opening);
      const e = findEdition(r, a);
      check(e.author === actor, "UNAVAILABLE");
      check(history(r, a.family).length === a.expected, "HEAD_MOVED");
      for (const w of a.added) getWork(r, w);
      check(!history(r, a.family).some(x => x.edition === a.edition && x.kind === "withdraw"), "WITHHELD");
      const publishing = op === "publish" || op === "propose";
      if (!publishing) eligible(r, e);
      for (const dependency of e.depends) if (publishing) eligible(r, dependency);
      const delta: Change = { ...a, id: proposal ?? uid(), at: s.now, author: actor, serial: a.expected + 1,
        prior: head(r, a.family)?.edition, kind: publishing ? "publish" :
          (op === "correct" ? "correction" : "withdraw") };
      if (op === "propose") delta.proposal = true;
      if (proposal) {
        const old = r.changes.find(x => x.id === proposal);
        check(old?.proposal && canonical(old) === canonical({ ...delta, proposal: true, at: old.at }), "FENCED");
        r.changes = r.changes.filter(x => x !== old);
      }
      const affected = discover(s, r, delta);
      return { change: delta.id, serial: delta.serial, affected, coverage: "registered references only" };
    }
    case "observeSource": {
      // Latest-byte probes are not complete history. Keep drift outside the track head.
      const a = z.object({ family: resource, observed: digest }).strict().parse(raw);
      const current = head(r, a.family);
      check(current, "UNAVAILABLE");
      const e = findEdition(r, current);
      const prior = r.probes.find(p => p.family === a.family);
      if (prior?.observed === a.observed) return { unchanged: true, coverage: "latest bytes only" };
      r.probes = [...r.probes.filter(p => p !== prior), a];
      const affected = a.observed === e.digest && !prior ? [] : discover(s, r, {
        family: a.family, edition: e.edition, id: uid(), at: s.now, author: e.author, kind: "drift",
        serial: history(r, a.family).length + 1, summary: "An independent source check observed different bytes.",
        assumptions: [], added: [],
      });
      return { affected, coverage: "latest bytes only" };
    }
    case "seal": return sealRun(s, r, raw);
    case "adopt": {
      const a = attempt.extend({ successor: id }).parse(raw);
      const old = findRun(r, a.run);
      const next = findRun(r, a.successor);
      const previous = r.pointers.filter(x => x.work === old.work).at(-1);
      check(previous?.generation === a.generation && previous.run === old.id && old.digest === a.manifest &&
        next.parent === old.id && getWork(r, next.work).owner === actor && next.owner === actor, "FENCED");
      for (const p of next.pins) eligible(r, p);
      const pointer = { work: old.work, run: next.id, generation: a.generation + 1, at: s.now };
      r.pointers.push(pointer);
      const changed = next.pins.filter(p => !old.pins.some(x => canonical(x) === canonical(p)));
      return { ...pointer, changed, reverify: "all unproven dependency sets" };
    }
    case "attestConsumption": {
      const a = attempt.extend({ pin, observed: digest, property: text }).parse(raw);
      const run = live(r, a);
      check(a.observed === a.pin.digest && run.pins.some(p => canonical(p) === canonical(a.pin)), "MIXED_PINS");
      recordReference(s, r, { ...a.pin, kind: "loaded", property: a.property, work: run.work, evidence: run.id });
      r.consumed.push({ run: run.id, generation: a.generation, assignment: getWork(r, run.work).generation,
        actor, at: s.now, pin: a.pin });
      return { loaded: a.pin, run: run.id };
    }
    case "verifyOutput": {
      const a = proof.parse(raw);
      const run = live(r, a);
      const owner = getWork(r, run.work).owner;
      check(owner && actor !== owner && consumed(r, run, a.generation, owner), "UNVERIFIED");
      check(run.pins.every(p => a.allowed.some(q => canonical(p) === canonical(q)) &&
        findEdition(r, p).suite === a.suite), "UNVERIFIED");
      const receipt = { id: uid(), output: a.output, manifest: run.digest, at: s.now, verifier: actor,
        grant: s.binding.key, assignment: getWork(r, run.work).generation,
        serial: r.changes.length, publicationCut: publicationCut(r), run: run.id,
        generation: a.generation, target: a.target, suite: a.suite,
        expires: Math.min(s.now + 30_000, s.binding.expires) };
      r.receipts.push(receipt);
      return receipt;
    }
    case "commitAcceptance": {
      const a = attempt.extend({ proof: id, output: digest, target: id }).parse(raw);
      const run = live(r, a);
      const receipt = r.receipts.find(p => p.id === a.proof);
      check(receipt && receipt.generation === a.generation && receipt.run === run.id &&
        getWork(r, run.work).generation === receipt.assignment &&
        row(s.db, "SELECT 1 FROM grants WHERE key=? AND revoked=0", receipt.grant) &&
        receipt.output === a.output && receipt.target === a.target && receipt.publicationCut === publicationCut(r) &&
        receipt.expires > s.clock() && !r.accepted.some(c => c.proof === a.proof), "FENCED");
      const accepted = { proof: receipt.id, at: s.now };
      r.accepted.push(accepted);
      return accepted;
    }
    default: throw new Error("unknown registry mutation");
  }
}

export const operations: Record<string, Permission> = {
  assign: "assign", reference: "coordinate", send: "coordinate", signals: "coordinate",
  stageEdition: "publish", publish: "publish", propose: "publish", withdrawEdition: "publish", correct: "publish",
  observeSource: "attest", seal: "seal", adopt: "seal", attestConsumption: "attest",
  verifyOutput: "verify", commitAcceptance: "release",
};
export const registryReads = ["previewImpact", "reviews", "inbox", "checkReferences", "inspect", "compare", "resolve"];

export function registryCall(s: Session, op: string, params: unknown, nonce: string): unknown {
  if (Object.hasOwn(operations, op)) {
    requirePermission(s, operations[op]);
    const perform = () => {
      const r = readRegistry(s);
      const result = act(s, r, op, params);
      saveRegistry(s, r);
      return result;
    };
    // Dispatching is current-state work. A retry must not re-offer a cancelled ping.
    return op === "signals" ? perform() : once(s, op, nonce, params, perform);
  }
  requirePermission(s, "coordinate");
  const r = readRegistry(s);
  switch (op) {
    case "inbox": return inbox(s, r);
    case "reviews": return listReviews(s, r);
    case "previewImpact": return matches(r, publication.parse(params));
    case "inspect": return findEdition(r, selected.parse(params));
    case "compare": {
      const a = z.object({ from: selected, to: selected }).strict().parse(params);
      return { from: findEdition(r, a.from), to: findEdition(r, a.to), compatibility: "unknown" };
    }
    case "resolve": return resolve(r, seal.parse(params).roots);
    case "checkReferences": {
      const a = z.object({ run: id }).strict().parse(params);
      const run = findRun(r, a.run);
      const w = getWork(r, run.work);
      check(w.owner === s.binding.actor || s.binding.permissions.includes("assign"), "UNAVAILABLE");
      return { run, pointer: r.pointers.filter(x => x.work === run.work).at(-1),
        positions: run.pins.map(p => {
          const changes = history(r, p.family);
          const open = changes.find(c => r.reviews.some(v => v.work === run.work && v.change === c.id && !v.reviewed));
          const consumedAt = r.consumed.filter(c => c.run === run.id && c.assignment === w.generation &&
            c.actor === w.owner && canonical(c.pin) === canonical(p)).at(-1)?.at;
          return { pinned: p, loaded: consumedAt === undefined ? null : p, consumedAt,
            available: head(r, p.family)?.edition, checked: changes.length,
            reviewed: open ? open.serial - 1 : changes.length, changes,
            withdrawn: changes.some(x => x.edition === p.edition && x.kind === "withdraw") };
        }), reviews: listReviews(s, r).filter(v => v.work === run.work) };
    }
    default: check(false, "UNSUPPORTED");
  }
}
