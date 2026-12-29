import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { canonical, check, distinct, id, int, label, sha, uid } from "./common.js";
import { affected, openExchange, requireCurrent, requireOwner, workOf } from "./coordination.js";
import type { Context } from "./control.js";
import { target } from "./grounding.js";

type Family = { family: string; owner: string; suite: string; serial: number; scopes: string };
type Edition = {
  edition: string;
  family: string;
  data: Uint8Array;
  digest: string;
  descriptor: string;
  withdrawn: number | null;
};
type Publication = {
  id: string;
  family: string;
  track: string;
  serial: number;
  edition: string;
  issued: number;
  issuer: string;
  reason: string;
  kind: string;
};
type Pin = {
  family: string;
  edition: string;
  digest: string;
  depends: string[];
  publication: string;
  suite: string;
};
type Selector = { family: string; edition?: string; track?: string; expectedSerial?: number };
type Manifest = {
  format: "uc.run/1";
  project: string;
  work: string;
  roots: Selector[];
  pins: Pin[];
  run: string;
  parent?: string;
  tree: string;
  snapshot: string;
  environment: string;
  authority: number;
  assignment: number;
  owner: string;
  at: number;
};
type Attempt = { work: string; run: string; generation: number; owner: string };
type Tracked = { family: string; path: string; digest: string; observed: string; version: number };
type Receipt = { actor: string; at: number; data: string };
type Params = Record<string, unknown>;

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const selector = z
  .object({ family: id, edition: id.optional(), track: id.optional(), expectedSerial: int.optional() })
  .strict();
const plan = z
  .object({
    work: id,
    assignment: int,
    roots: z.array(selector).min(1).max(64),
    parent: id.optional(),
    snapshot: id,
    environment: id,
  })
  .strict();
const stage = z
  .object({
    family: id,
    edition: id,
    artifact: z.string().max(2_000_000),
    media: z.enum(["text/plain", "application/json"]),
    depends: z
      .array(z.object({ family: id, edition: id, digest, length: int.optional() }).strict())
      .max(64)
      .default([]),
    properties: z.array(label).min(1).max(32),
    suite: id,
  })
  .strict();
const change = z
  .object({
    family: id,
    edition: id,
    track: id.default("stable"),
    expectedSerial: int,
    reason: label,
    assumptions: z.array(id).max(32).default([]),
    owners: z.array(id).max(32).default([]),
    contact: label.optional(),
    proposal: id.optional(),
  })
  .strict();
const attempt = z.object({ work: id, run: id, generation: int }).strict();
const policy = z
  .object({
    target: id,
    work: id,
    output: target,
    digest,
    editions: z.array(id).min(1),
    suites: z.array(id).min(1),
  })
  .strict();

function family(c: Context, name: string) {
  return c.need<Family>("SELECT * FROM families WHERE family=?", id.parse(name));
}
function sourceOwner(c: Context, name: string) {
  c.require("producer");
  const f = family(c, name);
  check(f.owner === c.user.principal, "UNAVAILABLE");
  return f;
}
function artifact(c: Context, name: string, live = true) {
  const e = c.need<Edition>("SELECT * FROM editions WHERE edition=?", id.parse(name));
  const info = JSON.parse(e.descriptor);
  check(e.digest === sha(e.data) && e.data.length === info.length && (!live || !e.withdrawn), "UNAVAILABLE");
  return { ...e, info: info as Omit<z.output<typeof stage>, "artifact"> & { length: number } };
}
function head(c: Context, name: string, track: string) {
  return c.one<Publication>(
    "SELECT p.* FROM heads h JOIN publications p ON p.id=h.publication WHERE h.family=? AND h.track=?",
    name,
    track,
  );
}
function ownedFile(c: Context, path: string) {
  const real = realpathSync(join(c.meta.source, target.parse(path)));
  const rel = relative(c.meta.source, real);
  check(rel !== "" && !rel.startsWith(".." + sep) && rel !== "..", "UNAVAILABLE");
  const stat = statSync(real);
  check(stat.isFile() && stat.size <= 8 * 1024 * 1024, "UNAVAILABLE");
  return sha(readFileSync(real));
}
function tracked(c: Context, name: string) {
  return c.one<Tracked>("SELECT * FROM tracked WHERE family=?", name);
}
function clean(c: Context, name: string) {
  const f = tracked(c, name);
  if (f) check(f.observed === f.digest && f.digest === ownedFile(c, f.path), "FENCED");
}

function stageEdition(c: Context, params: Params) {
  const p = stage.parse(params);
  const f = sourceOwner(c, p.family);
  check(!c.one("SELECT 1 FROM editions WHERE edition=?", p.edition), "KEY_REUSED");
  check(p.suite === f.suite);
  for (const dep of p.depends) {
    const e = artifact(c, dep.edition);
    check(
      e.family === dep.family &&
        e.digest === dep.digest &&
        (dep.length === undefined || dep.length === e.data.length) &&
        dep.family !== p.family,
      "MIXED_PINS",
    );
  }
  const data = Buffer.from(p.artifact);
  check(data.toString() === p.artifact && data.length <= 1024 * 1024, "LIMIT");
  if (p.media === "application/json") JSON.parse(p.artifact);
  const { artifact: ignored, ...descriptor } = p;
  const hash = sha(data);
  c.run(
    "INSERT INTO editions VALUES (?,?,?,?,?,NULL)",
    p.edition,
    p.family,
    hash,
    data,
    canonical({ ...descriptor, length: data.length }),
  );
  return { edition: p.edition, family: p.family, digest: hash, length: data.length };
}

function review(
  c: Context,
  publication: Publication,
  extras: string[],
  assumptions: string[],
  body?: string,
) {
  const f = family(c, publication.family);
  const entries = affected(c, [publication.family, ...assumptions], extras);
  const issued = entries.map(({ w, reasons }) => {
    const why = [
      publication.kind + " " + f.family + " " + publication.edition + " — " + publication.reason,
      ...reasons,
    ];
    return openExchange(
      c,
      w,
      publication.id,
      publication.issuer,
      why,
      publication.kind === "proposal" ? null : publication.issued,
      body,
      JSON.parse(f.scopes),
    );
  });
  return {
    affected: issued,
    coverage: "authorized dependencies only",
    outreach: body ? "producer" : "workspace",
  };
}
function record(c: Context, p: Publication, previous?: string) {
  c.run(
    "INSERT INTO publications VALUES(?,?,?,?,?,?,?,?,?,?)",
    p.id,
    p.family,
    p.track,
    p.serial,
    p.edition,
    previous ?? null,
    p.issued,
    p.issuer,
    p.reason,
    p.kind,
  );
  check(
    c.run("UPDATE families SET serial=? WHERE family=? AND serial=?", p.serial, p.family, p.serial - 1)
      .changes === 1,
    "HEAD_MOVED",
  );
}

function publish(c: Context, params: Params, op: string) {
  const p = change.parse(params);
  const f = sourceOwner(c, p.family);
  const e = artifact(c, p.edition);
  check(f.family === e.family && p.expectedSerial === f.serial, "HEAD_MOVED");
  const old = head(c, p.family, p.track);
  const matches = affected(c, [p.family, ...p.assumptions], p.owners);
  if (op === "previewImpact")
    return {
      prior: old?.edition,
      proposed: e.edition,
      serial: f.serial,
      stakeholders: matches.map(({ w, reasons }) => ({
        work: w.work,
        owner: w.owner,
        channel: w.channel,
        reasons,
        generation: w.generation,
      })),
      coverage: "visible only",
    };
  const proposal = op === "propose";
  const pub: Publication = {
    id: p.proposal ?? uid(),
    family: f.family,
    edition: e.edition,
    track: p.track,
    serial: f.serial + 1,
    issued: c.clock(),
    issuer: f.owner,
    reason: p.reason,
    kind: proposal ? "proposal" : "publication",
  };
  const identity = sha(
    canonical([f.family, e.edition, f.serial, p.track, p.reason, p.assumptions, p.owners]),
  );
  if (proposal) {
    check(!p.proposal && p.contact);
    c.run("INSERT INTO proposals VALUES(?,?,?,NULL)", pub.id, f.owner, identity);
  } else {
    if (p.proposal)
      check(
        c.run(
          "UPDATE proposals SET publication=? WHERE id=? AND identity=? AND producer=? AND publication IS NULL",
          pub.id,
          p.proposal,
          identity,
          f.owner,
        ).changes === 1,
        "FENCED",
      );
    clean(c, p.family);
    for (const dep of e.info.depends) artifact(c, dep.edition);
    record(c, pub, old?.id);
    c.run(
      "INSERT INTO heads VALUES(?,?,?) ON CONFLICT DO UPDATE SET publication=excluded.publication",
      f.family,
      p.track,
      pub.id,
    );
    if (c.user.workspace) {
      const key = "report-" + pub.id;
      c.run(
        "INSERT INTO hub_queue VALUES(?,?,?,?,NULL,?,?)",
        key,
        "recordWorkChange",
        f.owner,
        canonical({
          kind: "publication",
          summary: p.reason,
          contractRefs: [f.family],
          assumptionIds: p.assumptions,
          severity: "advisory",
          command: { id: key },
        }),
        pub.id,
        c.user.workspace,
      );
    }
  }
  return { publication: pub, ...review(c, pub, p.owners, p.assumptions, p.contact) };
}

function withdraw(c: Context, p: Params) {
  const e = artifact(c, id.parse(p.edition));
  const f = sourceOwner(c, e.family);
  const pub: Publication = {
    id: uid(),
    family: f.family,
    edition: e.edition,
    serial: f.serial + 1,
    track: "all",
    reason: label.parse(p.reason),
    kind: "withdrawal",
    issued: c.clock(),
    issuer: f.owner,
  };
  c.run("UPDATE editions SET withdrawn=? WHERE edition=?", pub.serial, e.edition);
  record(c, pub);
  return { publication: pub, ...review(c, pub, [], []) };
}

function poll(c: Context, name: string) {
  const f = family(c, name);
  const current = tracked(c, name);
  if (!current) return;
  const actual = ownedFile(c, current.path);
  if (current.observed === actual) return;
  const pub: Publication = {
    id: uid(),
    family: f.family,
    edition: "unpublished",
    serial: f.serial + 1,
    track: "draft",
    reason: "Tracked input changed between checks. Intervening edits unknown.",
    kind: "drift",
    issued: c.clock(),
    issuer: f.owner,
  };
  record(c, pub);
  c.run("UPDATE tracked SET observed=?,version=version+1 WHERE family=?", actual, f.family);
  return { publication: pub, ...review(c, pub, [], []) };
}

function manifest(c: Context, key: string) {
  const row = c.need<{ descriptor: string; digest: string }>(
    "SELECT * FROM manifests WHERE run=?",
    id.parse(key),
  );
  check(sha(row.descriptor) === row.digest, "FENCED");
  return { manifest: JSON.parse(row.descriptor) as Manifest, digest: row.digest };
}
function resolve(c: Context, params: Params, seal: boolean) {
  const p = plan.parse(params);
  const work = requireOwner(c, p.work, p.assignment);
  if (p.parent) check(manifest(c, p.parent).manifest.work === p.work, "FENCED");
  const chosen = new Map<string, Pin>();
  function visit(sel: Selector, path: Set<string>) {
    check(path.size < 64 && chosen.size <= 128, "LIMIT");
    const f = family(c, sel.family);
    check(!path.has(f.family), "MIXED_PINS");
    clean(c, f.family);
    if (sel.expectedSerial !== undefined) check(sel.expectedSerial === f.serial, "HEAD_MOVED");
    if (!sel.edition) check(sel.expectedSerial !== undefined, "HEAD_MOVED");
    check(!(sel.track && sel.edition));
    const publication = sel.edition
      ? c.one<Publication>(
          "SELECT * FROM publications WHERE family=? AND edition=? AND kind='publication' ORDER BY serial DESC LIMIT 1",
          f.family,
          sel.edition,
        )
      : head(c, f.family, sel.track ?? "stable");
    check(publication, "UNAVAILABLE");
    const edition = artifact(c, publication.edition);
    const existing = chosen.get(f.family);
    if (existing) {
      check(existing.edition === edition.edition, "MIXED_PINS");
      return;
    }
    chosen.set(f.family, {
      family: f.family,
      edition: edition.edition,
      digest: edition.digest,
      publication: publication.id,
      depends: edition.info.depends.map((dep) => dep.family).sort(),
      suite: f.suite,
    });
    const next = new Set([...path, f.family]);
    for (const dep of edition.info.depends) {
      visit({ family: dep.family, edition: dep.edition }, next);
      check(chosen.get(dep.family)?.digest === dep.digest, "MIXED_PINS");
    }
  }
  for (const root of p.roots) visit(root, new Set());
  const pins = [...chosen.values()].sort((a, b) => a.family.localeCompare(b.family));
  if (!seal) return { pins, preview: true };
  const run = uid();
  const m: Manifest = {
    format: "uc.run/1",
    project: c.meta.project,
    work: p.work,
    assignment: p.assignment,
    roots: p.roots,
    pins,
    run,
    parent: p.parent,
    tree: sha(c.user.tree),
    snapshot: p.snapshot,
    environment: p.environment,
    authority: c.meta.generation,
    owner: c.user.principal,
    at: c.clock(),
  };
  const body = canonical(m);
  c.run("INSERT INTO manifests VALUES(?,?,?,?,?)", run, p.work, m.owner, sha(body), body);
  for (const pin of pins) {
    c.run(
      "INSERT INTO dependencies VALUES(?,?,?,?,?,NULL,?) ON CONFLICT DO NOTHING",
      work.work,
      pin.family,
      pin.edition,
      "sealed input",
      "retained",
      run,
    );
    const serial = family(c, pin.family).serial;
    c.run(
      "INSERT INTO source_positions VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
      p.work,
      pin.family,
      serial,
      serial,
    );
  }
  return { run, digest: sha(body), pins };
}

function ensureLive(c: Context, m: Manifest) {
  requireCurrent(c, m.work, m.assignment);
  for (const pin of m.pins) {
    clean(c, pin.family);
    const e = artifact(c, pin.edition);
    check(e.digest === pin.digest && e.family === pin.family, "MIXED_PINS");
  }
}

function adopt(c: Context, params: Params) {
  const a = attempt.parse(params);
  const { manifest: m } = manifest(c, a.run);
  requireOwner(c, a.work, m.assignment);
  check(a.work === m.work && m.owner === c.user.principal, "FENCED");
  ensureLive(c, m);
  const old = c.one<Attempt>("SELECT * FROM attempts WHERE work=?", a.work);
  check((old?.generation ?? 0) === a.generation && old?.run === m.parent, "FENCED");
  const before = old ? manifest(c, old.run).manifest.pins : [];
  const changed = new Set(
    [...m.pins, ...before]
      .filter(
        (pin) =>
          !before.some(
            (o) => o.family === pin.family && o.digest === pin.digest && o.edition === pin.edition,
          ) ||
          !m.pins.some(
            (o) => o.family === pin.family && o.digest === pin.digest && o.edition === pin.edition,
          ),
      )
      .map((pin) => pin.family),
  );
  for (const dep of changed) for (const pin of m.pins) if (pin.depends.includes(dep)) changed.add(pin.family);
  const next = a.generation + 1;
  c.run(
    "INSERT INTO attempts VALUES(?,?,?,?) ON CONFLICT(work) DO UPDATE SET run=excluded.run,generation=excluded.generation,owner=excluded.owner",
    a.work,
    a.run,
    next,
    c.user.principal,
  );
  c.log("adopt", { ...a, generation: next });
  return {
    run: m.run,
    generation: next,
    recheck: [...changed],
    unchanged: m.pins.filter((p) => !changed.has(p.family)).map((p) => p.family),
  };
}

function active(c: Context, a: Attempt | z.output<typeof attempt>) {
  const yes = c.one(
    "SELECT 1 FROM attempts WHERE run=? AND work=? AND generation=?",
    a.run,
    a.work,
    a.generation,
  );
  check(yes, "FENCED");
  const resolved = manifest(c, a.run);
  ensureLive(c, resolved.manifest);
  return resolved;
}
function attest(c: Context, p: Params) {
  const a = attempt.parse({ work: p.work, run: p.run, generation: p.generation });
  const { manifest: m, digest: hash } = active(c, a);
  check(
    sha(c.user.tree) === m.tree &&
      c.user.run === m.run &&
      c.user.task === m.work &&
      c.user.snapshot === m.snapshot &&
      c.user.environment === m.environment &&
      p.manifestDigest === hash,
    "FENCED",
  );
  const inputs = z.array(z.object({ edition: id, digest }).strict()).parse(p.reads);
  const expected = m.pins.map((i) => ({ edition: i.edition, digest: i.digest }));
  check(canonical(inputs) === canonical(expected), "MIXED_PINS");
  for (const pin of m.pins)
    c.run(
      "INSERT INTO dependencies VALUES(?,?,?,?,?,NULL,?) ON CONFLICT DO NOTHING",
      m.work,
      pin.family,
      pin.edition,
      "observed artifact",
      "consumed",
      m.run,
    );
  return { receipt: c.log("loaded", { ...a, manifestDigest: hash, reads: inputs }) };
}

function checkReferences(c: Context, p: Params) {
  const work = id.parse(p.work);
  const w = requireOwner(c, work, int.parse(p.assignment));
  const loaded = c.one<Attempt>("SELECT * FROM attempts WHERE work=?", work);
  const pins = loaded ? manifest(c, loaded.run).manifest.pins : [];
  const families = distinct(
    c.all<{ family: string }>("SELECT family FROM dependencies WHERE work=?", work).map((r) => r.family),
  );
  const entries = [];
  for (const name of families) {
    if (!c.one("SELECT 1 FROM families WHERE family=?", name)) continue;
    poll(c, name);
    const f = family(c, name);
    const pos = c.one<{ checked: number; reviewed: number }>(
      "SELECT * FROM source_positions WHERE work=? AND family=?",
      work,
      name,
    ) ?? { checked: 0, reviewed: 0 };
    const revisions = c.all<Publication>(
      "SELECT * FROM publications WHERE family=? AND serial>? ORDER BY serial",
      name,
      pos.checked,
    );
    let next = pos.checked;
    for (const pub of revisions) {
      check(pub.serial === next + 1, "INCOMPLETE");
      const found = c.one(
        "SELECT 1 FROM exchanges WHERE change_id=? AND work=? AND generation=?",
        pub.id,
        work,
        w.generation,
      );
      if (!found)
        openExchange(
          c,
          w,
          pub.id,
          pub.issuer,
          ["possible " + name + " " + pub.kind + " " + pub.reason],
          pub.issued,
        );
      c.run(
        "INSERT INTO source_reviews VALUES(?,?,?,?,NULL) ON CONFLICT DO NOTHING",
        work,
        name,
        pub.serial,
        w.generation,
      );
      next = pub.serial;
    }
    check(next === f.serial, "INCOMPLETE");
    c.run(
      "INSERT INTO source_positions VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET checked=excluded.checked",
      work,
      name,
      next,
      pos.reviewed,
    );
    entries.push({
      family: name,
      loaded: pins.find((pin) => pin.family === name)?.edition,
      available: head(c, name, "stable")?.edition,
      checked: next,
      reviewed: pos.reviewed,
      revisions,
      pending: c.all(
        "SELECT serial FROM source_reviews WHERE work=? AND family=? AND generation=? AND disposition IS NULL",
        work,
        name,
        w.generation,
      ),
    });
  }
  return { work, entries, coverage: "registry and observed tracked bytes only" };
}

function reviewRevision(c: Context, p: Params) {
  const w = requireOwner(c, id.parse(p.work), int.parse(p.assignment));
  const f = family(c, id.parse(p.family));
  const serial = int.parse(p.serial);
  const result = c.run(
    "UPDATE source_reviews SET disposition=? WHERE work=? AND generation=? AND family=? AND serial=? AND disposition IS NULL",
    label.parse(p.disposition),
    w.work,
    w.generation,
    f.family,
    serial,
  );
  check(result.changes === 1, "FENCED");
  const pos = c.need<{ checked: number; reviewed: number }>(
    "SELECT * FROM source_positions WHERE work=? AND family=?",
    w.work,
    f.family,
  );
  while (
    pos.reviewed < pos.checked &&
    c.one(
      "SELECT 1 FROM source_reviews WHERE work=? AND family=? AND generation=? AND serial=? AND disposition IS NOT NULL",
      w.work,
      f.family,
      w.generation,
      pos.reviewed + 1,
    )
  )
    pos.reviewed++;
  c.run("UPDATE source_positions SET reviewed=? WHERE work=? AND family=?", pos.reviewed, w.work, f.family);
  return pos;
}

function authorize(c: Context, p: Params) {
  const a = attempt.parse({ work: p.work, run: p.run, generation: p.generation });
  const { manifest: m } = active(c, a);
  check(p.governance === true && p.impactsClear === true && p.coverage === true, "INCOMPLETE");
  const expiry = c.clock() + 30000;
  const permit = c.log("clearance", { ...a, evidence: id.parse(p.evidence), expiry });
  c.run(
    "INSERT INTO clearance VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET witness=excluded.witness,permit=excluded.permit,expiry=excluded.expiry",
    m.run,
    a.generation,
    c.user.grant,
    permit,
    expiry,
  );
  return { permit, expiry };
}

function verify(c: Context, p: Params, commit: boolean) {
  const a = attempt.parse({ work: p.work, run: p.run, generation: p.generation });
  const { manifest: m, digest: manifestDigest } = active(c, a);
  const r = c.need<{ definition: string }>(
    "SELECT * FROM releases WHERE target=? AND work=?",
    id.parse(p.target),
    a.work,
  );
  const bound = policy.parse(JSON.parse(r.definition));
  check(
    canonical(m.pins.map((pin) => pin.edition).sort()) === canonical(bound.editions.sort()),
    "MIXED_PINS",
  );
  check(
    m.pins.every((pin) => bound.suites.includes(pin.suite)),
    "INCOMPLETE",
  );
  const actual = ownedFile(c, bound.output);
  check(actual === bound.digest, "INCOMPATIBLE");
  const receipt = c.need<Receipt>(
    "SELECT * FROM history WHERE id=? AND kind='loaded'",
    id.parse(p.consumption),
  );
  const loaded = JSON.parse(receipt.data);
  check(
    loaded.run === m.run && loaded.generation === a.generation && loaded.manifestDigest === manifestDigest,
    "FENCED",
  );
  check(receipt.actor !== c.user.principal, "FENCED");
  const permit = c.need<{ permit: string; profile: string; expiry: number }>(
    `SELECT permit,profile,expiry FROM clearance JOIN permits ON grant_id=witness
    WHERE active=1 AND run=? AND generation=?`,
    a.run,
    a.generation,
  );
  const witness = JSON.parse(permit.profile);
  check(
    permit.expiry > c.clock() &&
      witness.expires > c.clock() &&
      ![receipt.actor, c.user.principal].includes(witness.principal),
    "FENCED",
  );
  for (const pin of m.pins) {
    const pos = c.need<{ checked: number; reviewed: number }>(
      "SELECT * FROM source_positions WHERE work=? AND family=?",
      m.work,
      pin.family,
    );
    check(pos.reviewed === family(c, pin.family).serial && pos.checked === pos.reviewed, "INCOMPLETE");
  }
  const proof = {
    ...a,
    manifestDigest,
    policy: c.meta.generation,
    target: bound.target,
    definition: sha(r.definition),
    actual,
    serials: m.pins.map((pin) => family(c, pin.family).serial),
    consumption: p.consumption,
    permit: permit.permit,
  };
  if (!commit)
    return {
      verification: c.log("verified", { proof, grant: c.user.grant, expiry: c.clock() + 15000 }),
      proof,
    };
  const saved = c.need<Receipt>(
    "SELECT * FROM history WHERE kind='verified' AND id=?",
    id.parse(p.verification),
  );
  check(saved.actor !== c.user.principal, "FENCED");
  const verified = JSON.parse(saved.data);
  const verifier = c.need<{ profile: string }>(
    "SELECT profile FROM permits WHERE grant_id=? AND active=1",
    verified.grant,
  );
  check(
    JSON.parse(verifier.profile).expires > c.clock() &&
      verified.expiry > c.clock() &&
      canonical(proof) === canonical(verified.proof),
    "FENCED",
  );
  return {
    acceptance: c.log("accepted", { proof, verification: p.verification }),
    contractEvidence: proof,
    historical: true,
  };
}

const readers = ["inspect", "compare", "resolve", "previewImpact", "manifest", "loadInputs"];
export const registryOps = [
  ...readers,
  "createFamily",
  "stageEdition",
  "publish",
  "withdraw",
  "propose",
  "seal",
  "adopt",
  "attestConsumption",
  "trackFile",
  "checkReferences",
  "reviewRevision",
  "authorizeRelease",
  "setTarget",
  "verifyOutput",
  "commitAcceptance",
];

export function registry(c: Context, op: string, p: Params, key: string) {
  c.feature("coordinate");
  if (["createFamily", "trackFile", "setTarget"].includes(op)) c.require("owner");
  else if (["stageEdition", "publish", "withdraw", "propose", "previewImpact"].includes(op))
    c.require("producer");
  else if (op === "attestConsumption") c.require("runner");
  else if (op === "authorizeRelease") c.require("witness");
  else if (op === "verifyOutput") c.require("verifier");
  else if (op === "commitAcceptance") c.require("release");
  else c.require("coordinate", "runner");
  function run(): unknown {
    switch (op) {
      case "createFamily": {
        const f = z
          .object({ family: id, owner: id, suite: id, modules: z.array(id).default([]) })
          .strict()
          .parse(p);
        c.run("INSERT INTO families VALUES(?,?,?,0,?)", f.family, f.owner, f.suite, canonical(f.modules));
        return f;
      }
      case "stageEdition":
        return stageEdition(c, p);
      case "previewImpact":
      case "publish":
      case "propose":
        return publish(c, p, op);
      case "withdraw":
        return withdraw(c, p);
      case "resolve":
      case "seal":
        return resolve(c, p, op === "seal");
      case "adopt":
        return adopt(c, p);
      case "manifest":
        return manifest(c, id.parse(p.run));
      case "inspect": {
        const { data, info, digest: hash, withdrawn } = artifact(c, id.parse(p.edition), false);
        return { info, digest: hash, withdrawn, artifact: Buffer.from(data).toString() };
      }
      case "compare": {
        const before = artifact(c, id.parse(p.before), false);
        const after = artifact(c, id.parse(p.after), false);
        check(before.family === after.family);
        return {
          before: before.info,
          after: after.info,
          changed: before.digest !== after.digest,
          compatibility: { forward: "unknown", reverse: "unknown" },
        };
      }
      case "loadInputs": {
        const a = attempt.parse(p);
        const { manifest: m, digest: hash } = active(c, a);
        check(
          sha(c.user.tree) === m.tree &&
            c.user.run === m.run &&
            c.user.task === m.work &&
            c.user.snapshot === m.snapshot &&
            c.user.environment === m.environment,
          "FENCED",
        );
        return {
          manifest: m,
          digest: hash,
          inputs: m.pins.map((pin) => ({
            edition: pin.edition,
            bytes: Buffer.from(artifact(c, pin.edition).data).toString("base64"),
          })),
        };
      }
      case "attestConsumption":
        return attest(c, p);
      case "checkReferences":
        return checkReferences(c, p);
      case "reviewRevision":
        return reviewRevision(c, p);
      case "trackFile": {
        const f = family(c, id.parse(p.family));
        const path = target.parse(p.file);
        const hash = ownedFile(c, path);
        c.run(
          "INSERT INTO tracked VALUES(?,?,?,?,1) ON CONFLICT DO UPDATE SET path=excluded.path,digest=excluded.digest,observed=excluded.observed,version=tracked.version+1",
          f.family,
          path,
          hash,
          hash,
        );
        c.run("UPDATE config SET generation=generation+1");
        return { digest: hash };
      }
      case "setTarget": {
        const t = policy.parse(p);
        c.run(
          "INSERT INTO releases VALUES(?,?,?) ON CONFLICT DO UPDATE SET work=excluded.work,definition=excluded.definition",
          t.target,
          t.work,
          canonical(t),
        );
        c.run("UPDATE config SET generation=generation+1");
        return { target: t.target };
      }
      case "authorizeRelease":
        return authorize(c, p);
      case "verifyOutput":
      case "commitAcceptance":
        return verify(c, p, op === "commitAcceptance");
      default:
        check(false, "UNSUPPORTED");
    }
  }
  return readers.includes(op) ? run() : c.once(key, { op, p }, run);
}
