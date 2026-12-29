import type { Owner, Session } from "./authority.js";
import { linkWork, notice, stakeholders } from "./contacts.js";
import { type Data, base64, canonical, hash, id, integer, list, object, oneOf, random, requireThat, text } from "./kernel.js";

// The launcher is the authority for family ownership and current release policy.
export function family(a: Owner, input: Data) {
  a.require("registry");
  const p = object(input, "family owner suite track");
  return a.db.transaction(() => {
    requireThat(!a.db.one("SELECT 1 FROM watch WHERE source=?", id(p.family)), "FENCED");
    a.db.run("INSERT INTO families VALUES(?,?,?,NULL,?,0,NULL)", id(p.family), id(p.owner), id(p.suite), id(p.track ?? "main"));
    a.bump();
    return { family: p.family };
  });
}
function lookup(s: Session, name: string, write = false) {
  const f = s.db.one("SELECT * FROM families WHERE id=?", id(name));
  requireThat(f && (!write || f.owner === s.actor), "UNAVAILABLE");
  return f;
}
function edition(s: Session, name: string, historical = false) {
  const row = s.db.one("SELECT * FROM editions WHERE id=?", id(name));
  requireThat(row && (historical || row.withdrawn === null) && hash(row.contents) === row.digest, "UNAVAILABLE");
  return row;
}
function publication(s: Session, eid: string) {
  const r = s.db.one("SELECT * FROM published WHERE edition=? AND status='published' ORDER BY serial DESC LIMIT 1", eid);
  requireThat(r, "UNAVAILABLE");
  return r;
}
function ownership(s: Session, work: string) {
  const a = s.db.one("SELECT * FROM assignments WHERE problem=? AND active=1", id(work));
  requireThat(a?.owner === s.actor && a.lease > s.now, "FENCED");
  return a;
}

// All roots, transitive dependencies and the permission cut are read in a
// single snapshot. Explicit pinned children never follow mutable track heads.
function resolve(s: Session, p: Data) {
  const seen = new Map<string, Data>();
  const pending = new Set<string>();
  function resolveOne(name: string, explicit?: string) {
    const f = lookup(s, name);
    const row = edition(s, explicit ?? f.head);
    requireThat(row.family === name && !pending.has(name), "MIXED_PINS");
    if (f.required) requireThat(f.required === row.id, "REQUIRED_FIX");
    if (seen.has(name)) {
      requireThat(seen.get(name)!.edition === row.id, "MIXED_PINS");
      return;
    }
    pending.add(name);
    const pub = publication(s, row.id);
    const deps = JSON.parse(row.deps) as Data[];
    for (const d of deps) resolveOne(d.family, d.edition);
    pending.delete(name);
    seen.set(name, { family: name, track: f.track, edition: row.id, publication: pub.id,
      digest: row.digest, bytes: row.contents.length, deps, suite: f.suite, serial: f.serial });
    requireThat(seen.size <= 128, "LIMIT");
  }
  const roots = list(p.roots, v => {
    const r = object(v, "family edition");
    resolveOne(id(r.family), r.edition ? id(r.edition) : undefined);
    return { family: r.family, edition: r.edition ?? null };
  });
  requireThat(roots.length);
  const owner = ownership(s, p.work);
  const data = { format: "uc.run/1", project: s.authority.control().project, work: p.work, assignment: owner.generation,
    snapshot: id(p.snapshot), environment: id(p.environment), roots, parent: p.parent ? id(p.parent) : null,
    pins: [...seen.values()].sort((x, y) => x.family.localeCompare(y.family)), epoch: s.authority.control().epoch };
  return { data, digest: hash(canonical(data)) };
}

function sealed(s: Session, run: string) {
  const row = s.db.one("SELECT * FROM runs WHERE id=?", id(run));
  requireThat(row && hash(row.manifest) === row.digest, "UNAVAILABLE");
  return { row, manifest: JSON.parse(row.manifest) as Data };
}
function valid(s: Session, manifest: Data) {
  for (const pin of manifest.pins) {
    const row = edition(s, pin.edition);
    const f = lookup(s, pin.family);
    requireThat(row.digest === pin.digest && row.contents.length === pin.bytes && row.family === pin.family, "FENCED");
    requireThat(!f.required || f.required === pin.edition, "REQUIRED_FIX");
  }
}
function current(s: Session, run: string, generation: number) {
  const { row, manifest } = sealed(s, run);
  const active = s.db.one("SELECT * FROM active WHERE work=?", row.work);
  requireThat(active?.run === run && active.generation === generation, "FENCED");
  const owner = s.db.one("SELECT * FROM assignments WHERE problem=? AND active=1", row.work);
  requireThat(owner && owner.owner === row.owner && owner.lease > s.now && owner.generation === manifest.assignment, "FENCED");
  valid(s, manifest);
  return { manifest, row };
}
function eligible(s: Session, run: string, attempt: number) {
  const { row, manifest } = current(s, run, attempt);
  for (const pin of manifest.pins) {
    const loaded = s.db.one(`SELECT * FROM loaded WHERE run=? AND attempt=? AND actor=? AND edition=? AND digest=?`,
      run, attempt, row.owner, pin.edition, pin.digest);
    requireThat(loaded, "UNVERIFIED");
  }
  requireThat(!s.db.one(`SELECT 1 FROM exchanges e JOIN sources c ON c.id=e.change_id
    WHERE e.problem=? AND e.resolution IS NULL`, row.work), "REVIEW_PENDING");
  return { row, manifest };
}

function compare(s: Session, a: string, b: string) {
  const old = edition(s, a, true);
  const next = edition(s, b, true);
  const pairs = [[a, b], [b, a]].map(([producer, consumer]) => ({
    producer, consumer, report: s.db.one("SELECT suite,verdict,evidence FROM compatibility WHERE producer=? AND consumer=? ORDER BY rowid DESC",
      producer, consumer) ?? { verdict: "unknown" },
  }));
  return { pairs, left: JSON.parse(old.detail), right: JSON.parse(next.detail),
    contentChanged: old.digest !== next.digest, dependenciesChanged: old.deps !== next.deps };
}
function stage(s: Session, input: Data) {
  const p = object(input, "family edition artifact deps detail");
  const f = lookup(s, p.family, true);
  const contents = base64(p.artifact);
  requireThat(contents.length);
  const detail = object(p.detail, "media format behavior suite");
  requireThat(detail.suite === f.suite && detail.format === 1);
  text(detail.behavior);
  oneOf(detail.media, "application/json text/plain application/octet-stream");
  const deps = list(p.deps ?? [], dep => {
    object(dep, "family edition");
    const row = edition(s, dep.edition);
    requireThat(row.family === dep.family && row.family !== p.family, "MIXED_PINS");
    publication(s, row.id);
    return { family: row.family, edition: row.id };
  }).sort((x, y) => x.family.localeCompare(y.family));
  requireThat(new Set(deps.map(d => d.family)).size === deps.length, "MIXED_PINS");
  const digest = hash(contents);
  s.db.run("INSERT INTO editions VALUES(?,?,?,?,?,?,NULL)", id(p.edition), f.id, digest, contents, canonical(deps), canonical(detail));
  return { edition: p.edition, digest, bytes: contents.length };
}
function publish(s: Session, input: Data, withdraw: boolean) {
  const p = object(input, "family edition expected change summary properties extra opening required");
  const f = lookup(s, p.family, true);
  const e = edition(s, p.edition);
  requireThat(e.family === f.id, "MIXED_PINS");
  requireThat(integer(p.expected) === f.serial, "HEAD_MOVED");
  const serial = f.serial + 1;
  if (withdraw) {
    publication(s, e.id);
    s.db.run("UPDATE editions SET withdrawn=? WHERE id=?", s.now, e.id);
    s.db.run("UPDATE families SET serial=?,head=CASE WHEN head=? THEN NULL ELSE head END WHERE id=?", serial, e.id, f.id);
  } else {
    for (const dep of JSON.parse(e.deps)) edition(s, dep.edition);
    s.db.run("UPDATE families SET serial=?,head=?,required=CASE WHEN ? THEN ? ELSE required END WHERE id=?",
      serial, e.id, p.required === true ? 1 : 0, e.id, f.id);
  }
  const publicationId = id(p.change);
  s.db.run("INSERT INTO published VALUES(?,?,?,?,?,?,?,?)", publicationId, f.id, e.id, serial, f.head,
    s.actor, s.now, withdraw ? "withdrawn" : "published");
  const review = notice(s.authority, s.actor, { change: publicationId, source: f.id, serial,
    edition: e.id, properties: p.properties ?? [], extra: p.extra ?? [], summary: p.summary }, p.opening);
  s.authority.bump();
  return { ...review, serial, edition: e.id, withdrawn: withdraw };
}

export const registryRights: Record<string, string> = {
  inspect: "registry", compare: "registry", resolve: "seal", seal: "seal", adopt: "seal", previewImpact: "publish",
  stageEdition: "publish", publish: "publish", withdrawEdition: "publish", checkReferences: "registry",
  loadEdition: "consume", attestConsumption: "consume", attestCompatibility: "verify", verifyOutput: "verify", commitAcceptance: "seal",
};
export const readOnlyRegistry = ["inspect", "compare", "resolve", "previewImpact", "checkReferences", "loadEdition"];
export function registry(s: Session, op: string, p: Data, requestId: string) {
  s.authority.require("registry");
  requireThat(Object.hasOwn(registryRights, op), "UNSUPPORTED");
  const right = registryRights[op];
  s.check(right);
  if (readOnlyRegistry.includes(op)) {
    return s.db.transaction(() => {
      s.check(right);
      if (op === "compare") { object(p, "left right"); return compare(s, p.left, p.right); }
      if (op === "inspect") {
        object(p, "edition");
        const row = edition(s, p.edition, true);
        return { edition: row.id, digest: row.digest, detail: JSON.parse(row.detail), deps: JSON.parse(row.deps), withdrawn: row.withdrawn };
      }
      if (op === "resolve") { object(p, "work roots snapshot environment parent"); return resolve(s, p); }
      if (op === "previewImpact") {
        object(p, "family properties extra");
        lookup(s, p.family, true);
        return { targets: stakeholders(s.authority, p.family, list(p.properties ?? [], t => text(t, 160)), list(p.extra ?? [], id)) };
      }
      if (op === "checkReferences") {
        object(p, "run");
        const { row, manifest } = sealed(s, p.run);
        ownership(s, row.work);
        return { digest: row.digest, active: s.db.one("SELECT * FROM active WHERE work=?", row.work),
          references: manifest.pins.map((pin: Data) => {
            const f = lookup(s, pin.family);
            const changes = s.db.all(`SELECT u.id,u.serial,u.status,u.edition,e.resolution FROM published u
              LEFT JOIN exchanges e ON u.id=e.change_id AND e.problem=? WHERE u.family=? AND u.serial>? ORDER BY u.serial`,
            row.work, pin.family, pin.serial);
            let reviewed = pin.serial;
            for (const c of changes) { if (!c.resolution || c.serial !== reviewed + 1) break; reviewed++; }
            return { loaded: pin.edition, available: f.head, required: f.required, lastChecked: f.serial, reviewed,
              withdrawn: edition(s, pin.edition, true).withdrawn, changes };
          }) };
      }
      object(p, "run attempt edition");
      const { row, manifest } = current(s, p.run, p.attempt);
      requireThat(s.principal.run === row.id && row.owner === s.actor && manifest.pins.some((pin: Data) => pin.edition === p.edition), "FENCED");
      const artifact = edition(s, p.edition);
      return { artifact: Buffer.from(artifact.contents).toString("base64"), digest: artifact.digest, manifestDigest: row.digest };
    });
  }
  return s.change(op, requestId, p, right, () => {
    if (op === "stageEdition") return stage(s, p);
    if (op === "publish" || op === "withdrawEdition") return publish(s, p, op === "withdrawEdition");
    if (op === "seal") {
      object(p, "work roots snapshot environment parent expected");
      const { data, digest } = resolve(s, p);
      requireThat(p.expected === digest, "HEAD_MOVED");
      const run = random();
      if (data.parent) requireThat(sealed(s, data.parent).row.work === data.work, "FENCED");
      s.db.run("INSERT INTO runs VALUES(?,?,?,?,?,?,?)", run, s.actor, p.work, digest, canonical(data), data.parent, s.now);
      for (const pin of data.pins) linkWork(s.authority, { source: pin.family, edition: pin.edition, basis: "contract", problem: p.work, run });
      return { run, digest, pins: data.pins };
    }
    if (op === "adopt") {
      object(p, "run prior");
      const { row, manifest } = sealed(s, p.run);
      const owner = ownership(s, row.work);
      valid(s, manifest);
      const old = s.db.one("SELECT * FROM active WHERE work=?", row.work);
      requireThat((old?.generation ?? 0) === integer(p.prior) && (old?.run ?? null) === row.parent
        && owner.generation === manifest.assignment && row.owner === s.actor, "FENCED");
      const next = p.prior + 1;
      s.db.run(`INSERT INTO active VALUES(?,?,?) ON CONFLICT(work) DO UPDATE SET run=excluded.run,generation=excluded.generation`, row.work, p.run, next);
      s.db.run("INSERT INTO pointer_history VALUES(?,?,?,?)", row.work, next, p.run, s.now);
      s.authority.bump();
      const changed = new Set<string>();
      const before = old ? sealed(s, old.run).manifest : null;
      for (const pin of manifest.pins) {
        if (!before || before.snapshot !== manifest.snapshot || before.environment !== manifest.environment
          || !before.pins.some((q: Data) => q.edition === pin.edition && q.digest === pin.digest)) changed.add(pin.family);
      }
      for (const family of changed) {
        for (const pin of manifest.pins) if (pin.deps.some((d: Data) => d.family === family)) changed.add(pin.family);
      }
      return { attempt: next, run: p.run, recheck: [...changed] };
    }
    if (op === "attestConsumption") {
      object(p, "run attempt edition manifestDigest artifact");
      const { row, manifest } = current(s, p.run, p.attempt);
      const e = edition(s, p.edition);
      requireThat(row.owner === s.actor && s.principal.run === p.run && row.digest === p.manifestDigest
        && manifest.pins.some((pin: Data) => pin.edition === e.id) && hash(base64(p.artifact)) === e.digest, "FENCED");
      s.db.run("INSERT OR IGNORE INTO loaded VALUES(?,?,?,?,?,?)", p.run, p.attempt, s.actor, e.id, e.digest, s.now);
      return { loaded: e.id, digest: e.digest };
    }
    if (op === "attestCompatibility") {
      object(p, "producer consumer suite verdict evidence");
      const producer = edition(s, p.producer);
      const consumer = edition(s, p.consumer);
      s.db.run("INSERT INTO compatibility VALUES(?,?,?,?,?,?)", producer.id, consumer.id, id(p.suite),
        oneOf(p.verdict, "compatible incompatible unknown"), text(p.evidence), s.now);
      return { recorded: true };
    }
    if (op === "verifyOutput") {
      object(p, "run attempt suites manifestDigest artifact governance impactsClear");
      const { row, manifest } = eligible(s, p.run, p.attempt);
      requireThat(row.owner !== s.actor && s.principal.run === p.run && row.digest === p.manifestDigest
        && p.governance && p.impactsClear === true, "UNVERIFIED");
      const suites = object(p.suites);
      for (const pin of manifest.pins) requireThat(suites[pin.suite] === "passed", "UNVERIFIED");
      const proof = random();
      const digest = hash(base64(p.artifact));
      const evidence = { manifestDigest: row.digest, suites, governance: id(p.governance) };
      s.db.run("INSERT INTO checks VALUES(?,?,?,?,?,?,?,NULL)", proof, p.run, p.attempt, s.authority.control().epoch,
        digest, canonical(evidence), s.now + 30000);
      return { proof, digest, ...evidence };
    }
    object(p, "proof artifact");
    const check = s.db.one("SELECT * FROM checks WHERE id=?", id(p.proof));
    requireThat(check && check.accepted === null && check.expires > s.now && check.epoch === s.authority.control().epoch
      && hash(base64(p.artifact)) === check.digest, "FENCED");
    const { row } = eligible(s, check.run, check.attempt);
    requireThat(row.owner === s.actor, "UNAUTHENTICATED");
    s.db.run("UPDATE checks SET accepted=? WHERE id=?", s.now, check.id);
    return { contractEvidence: { run: row.id, manifest: row.digest, output: check.digest, proof: check.id, attempt: check.attempt } };
  });
}
