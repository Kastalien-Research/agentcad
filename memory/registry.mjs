import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  check,
  id,
  ids,
  digest,
  integer,
  note,
  parse,
  schema,
  z,
  get,
  run,
  rows,
  hash,
  canonical,
  uuid,
  unbase64,
} from "./primitives.mjs";
import { channelDDL, channelOps, channelReads, channels, obligations, owns, workAt } from "./channels.mjs";
import { requireAccess } from "./primitives.mjs";

export const registryDDL = [
  ...channelDDL,
  "CREATE TABLE receipts(actor TEXT, request TEXT, fingerprint TEXT, response TEXT, PRIMARY KEY(actor,request))",
  "CREATE TABLE editions(edition TEXT PRIMARY KEY, family TEXT, author TEXT, body BLOB, digest TEXT, media TEXT, dependencies TEXT, suite TEXT, properties TEXT, withdrawn INTEGER, staged INTEGER)",
  "CREATE TABLE heads(family TEXT PRIMARY KEY, serial INTEGER, edition TEXT, publication TEXT)",
  "CREATE TABLE proposals(proposal TEXT PRIMARY KEY, family TEXT, edition TEXT, delta TEXT, previous INTEGER, state TEXT, created INTEGER)",
  "CREATE TABLE tracks(family TEXT PRIMARY KEY, publisher TEXT, tree TEXT, path TEXT, digest TEXT, seq INTEGER, lease TEXT)",
  "CREATE TABLE runs(runId TEXT PRIMARY KEY, work TEXT, actor TEXT, manifest TEXT, digest TEXT, created INTEGER)",
  "CREATE TABLE attempts(work TEXT PRIMARY KEY, runId TEXT, generation INTEGER)",
  "CREATE TABLE loaded(runId TEXT, generation INTEGER, participant TEXT, edition TEXT, digest TEXT, manifest TEXT, observed INTEGER, PRIMARY KEY(runId,generation,participant,edition))",
  "CREATE TABLE tests(receipt TEXT PRIMARY KEY, runId TEXT, generation INTEGER, verifier TEXT, outcome TEXT, cut INTEGER, expires INTEGER, epoch INTEGER)",
  "CREATE TABLE accepted(receipt TEXT PRIMARY KEY, runId TEXT, generation INTEGER, output TEXT, attested INTEGER)",
];
const selector = schema({ family: id, edition: id.optional(), expected: integer.optional() });
const proposal = {
  family: id,
  edition: id,
  expected: integer,
  delta: note,
  extra: ids.default([]),
  opening: note.optional(),
};
const output = { runId: id, generation: integer.positive(), output: digest };
const shapes = {
  stageEdition: schema({
    family: id,
    edition: id,
    bytes: z.string().max(8 * 1024 * 1024),
    media: z.enum(["text/plain", "application/json", "application/octet-stream"]),
    suite: id,
    properties: note,
    dependencies: ids.default([]),
  }),
  publish: schema({ ...proposal, proposal: id.optional(), editorial: z.boolean().default(false) }),
  propose: schema({ ...proposal, opening: note }),
  withdrawEdition: schema({ family: id, edition: id, expected: integer, delta: note }),
  reportChange: schema({
    family: id,
    expected: integer,
    delta: note,
    extra: ids.default([]),
    opening: note.optional(),
  }),
  track: schema({ family: id, path: z.string().min(1).max(512) }),
  scan: schema({ family: id }),
  inspect: schema({ edition: id }),
  compare: schema({ first: id, second: id }),
  seal: schema({ work: id, roots: z.array(selector).min(1).max(32), parent: id.optional(), verifier: id }),
  resolve: schema({ roots: z.array(selector).min(1).max(32) }),
  resume: schema({ runId: id }),
  adopt: schema({ runId: id, expected: integer }),
  attestConsumption: schema({
    runId: id,
    generation: integer.positive(),
    edition: id,
    observed: digest,
    manifest: digest,
  }),
  verifyOutput: schema({
    ...output,
    manifest: digest,
    checks: ids,
    passed: z.literal(true),
    actualReads: ids,
    impactClear: z.literal(true),
    governance: z.literal(true),
    target: id,
    coverage: z.literal("complete"),
  }),
  commitAcceptance: schema({ ...output, receipt: id, target: id }),
};
export const registryOps = [...channelOps, ...Object.keys(shapes)];
export const registryReads = [...channelReads, "inspect", "compare", "resolve", "resume"];

function edition(db, key, active = true) {
  const value = get(db, "SELECT * FROM editions WHERE edition=?", key);
  check(value && (!active || !value.withdrawn) && value.digest === hash(value.body), "UNAVAILABLE");
  const { body, ...descriptor } = value;
  return { ...descriptor, length: body.length, dependencies: JSON.parse(value.dependencies) };
}
function head(db, family) {
  return get(db, "SELECT * FROM heads WHERE family=?", family) ?? { serial: 0 };
}
function published(db, descriptor) {
  return get(
    db,
    "SELECT changeId FROM changes WHERE family=? AND edition=? AND state='published' ORDER BY serial DESC LIMIT 1",
    descriptor.family,
    descriptor.edition,
  );
}
function closure(db, roots) {
  const pins = new Map();
  const visiting = new Set();
  function add(item) {
    check(!visiting.has(item.family) && visiting.size <= 32 && pins.size <= 256, "MIXED_PINS");
    const previous = pins.get(item.family);
    check(!previous || previous.edition === item.edition, "MIXED_PINS");
    if (previous) return;
    const pub = published(db, item);
    check(pub, "UNAVAILABLE");
    visiting.add(item.family);
    for (const dependency of item.dependencies) add(edition(db, dependency));
    visiting.delete(item.family);
    pins.set(item.family, { ...item, publication: pub.changeId });
  }
  for (const request of roots) {
    const current = head(db, request.family);
    if (request.expected !== undefined) check(request.expected === current.serial, "HEAD_MOVED");
    const key = request.edition ?? current.edition;
    check(key, "UNAVAILABLE");
    const item = edition(db, key);
    check(item.family === request.family, "MIXED_PINS");
    add(item);
  }
  return [...pins.values()].sort((a, b) => (a.family < b.family ? -1 : 1));
}
function loadRun(db, ctx, key) {
  const row = get(db, "SELECT * FROM runs WHERE runId=?", key);
  check(row && hash(row.manifest) === row.digest, "UNAVAILABLE");
  const manifest = JSON.parse(row.manifest);
  const work = workAt(db, row.work);
  owns(ctx, work);
  check(!ctx.run || ctx.run === key, "FENCED");
  check(
    manifest.tree === ctx.tree &&
      manifest.environment === ctx.environment &&
      manifest.treeId === ctx.treeId &&
      manifest.assignment === work.generation,
    "FENCED",
  );
  for (const pin of manifest.pins) {
    check(edition(db, pin.edition).digest === pin.digest, "UNAVAILABLE");
    const track = get(db, "SELECT * FROM tracks WHERE family=?", pin.family);
    if (track)
      check(
        track.digest && sample(track.tree, track.path) === track.digest && track.digest === pin.digest,
        "DRIFT",
      );
    const changed = get(
      db,
      "SELECT seq FROM changes WHERE family=? AND state='drift' AND seq>? LIMIT 1",
      pin.family,
      manifest.cut,
    );
    check(!changed, "DRIFT");
  }
  return { ...row, manifest };
}
export function currentAttempt(db, ctx, p) {
  const active = loadRun(db, ctx, p.runId);
  const attempt = get(db, "SELECT generation FROM attempts WHERE work=? AND runId=?", active.work, p.runId);
  check(attempt?.generation === p.generation, "FENCED");
  return active;
}
function scanFile(tree, path) {
  const source = resolve(tree, path);
  check(
    !path.split("/").some((s) => !s || s.startsWith(".")) &&
      source.startsWith(tree + sep) &&
      realpathSync(source) === source,
  );
  const info = lstatSync(source);
  check(info.isFile() && info.size <= 8 * 1024 * 1024, "LIMIT");
  return hash(readFileSync(source));
}
function sample(tree, path) {
  try {
    return scanFile(tree, path);
  } catch {
    return null;
  }
}
const cut = (db) => get(db, "SELECT COALESCE(MAX(seq),0) n FROM changes").n;

function change(db, ctx, p, state) {
  const before = head(db, p.family);
  check(before.serial === p.expected, "HEAD_MOVED");
  const serial = state === "proposal" ? null : before.serial + 1;
  const selected = p.edition ? edition(db, p.edition) : null;
  if (selected) check(selected.family === p.family, "UNAVAILABLE");
  if (state === "withdrawn") check(published(db, selected), "UNAVAILABLE");
  if (state === "published" || state === "proposal") {
    // Validate every input at publication, even if previously valid at staging.
    closure(
      db,
      selected.dependencies.map((key) => ({ family: edition(db, key).family, edition: key })),
    );
  }
  const changeId = p.proposal ?? uuid();
  if (p.proposal) {
    const previous = get(db, "SELECT * FROM changes WHERE changeId=? AND state='proposal'", changeId);
    const proposal = get(db, "SELECT * FROM proposals WHERE proposal=?", changeId);
    check(
      previous?.producer === ctx.actor &&
        proposal?.previous === p.expected &&
        proposal.family === p.family &&
        proposal.edition === p.edition &&
        proposal.delta === p.delta &&
        !p.editorial,
      "FENCED",
    );
    run(db, "UPDATE proposals SET state='published' WHERE proposal=?", changeId);
    // Preserve the original proposed terms. Record the actual publication separately.
    run(
      db,
      "UPDATE changes SET seq=?,serial=?,state='published',created=? WHERE changeId=?",
      cut(db) + 1,
      serial,
      ctx.time,
      changeId,
    );
    run(db, "UPDATE exchanges SET proposed=0 WHERE changeId=?", changeId);
  } else {
    run(
      db,
      "INSERT INTO changes(changeId,family,serial,producer,created,delta,edition,state,material) VALUES(?,?,?,?,?,?,?,?,?)",
      changeId,
      p.family,
      serial,
      ctx.actor,
      ctx.time,
      p.delta,
      p.edition ?? null,
      state,
      p.editorial ? 0 : 1,
    );
    if (!serial)
      run(
        db,
        "INSERT INTO proposals VALUES(?,?,?,?,?,?,?)",
        changeId,
        p.family,
        p.edition,
        p.delta,
        p.expected,
        state,
        ctx.time,
      );
  }
  if (state === "withdrawn") run(db, "UPDATE editions SET withdrawn=? WHERE edition=?", ctx.time, p.edition);
  if (serial) {
    const nextEdition = state === "published" ? p.edition : (before.edition ?? null);
    run(
      db,
      "INSERT INTO heads VALUES(?,?,?,?) ON CONFLICT(family) DO UPDATE SET serial=excluded.serial," +
        "edition=excluded.edition,publication=excluded.publication",
      p.family,
      serial,
      nextEdition,
      changeId,
    );
  }
  const event = get(db, "SELECT * FROM changes WHERE changeId=?", changeId);
  const targets = obligations(db, ctx, event, { ...p, proposal: state === "proposal" });
  return { ...event, targets, coverage: "visible dependencies only" };
}

export function register(db, ctx, op, input) {
  if (channelOps.includes(op)) return channels(db, ctx, op, input);
  const p = parse(shapes[op], input);
  requireAccess(ctx, "coordinate", "coordination");
  if (["stageEdition", "propose", "publish", "reportChange", "withdrawEdition", "track", "scan"].includes(op)) {
    requireAccess(ctx, "publish");
    check(ctx.families.includes(p.family), "UNAVAILABLE");
    if (op === "stageEdition") {
      const body = unbase64(p.bytes);
      for (const dep of p.dependencies) check(edition(db, dep).family !== p.family, "MIXED_PINS");
      check(!get(db, "SELECT 1 FROM editions WHERE edition=?", p.edition), "KEY_REUSED");
      run(
        db,
        "INSERT INTO editions VALUES(?,?,?,?,?,?,?,?,?,NULL,?)",
        p.edition,
        p.family,
        ctx.actor,
        body,
        hash(body),
        p.media,
        canonical(p.dependencies.sort()),
        p.suite,
        p.properties,
        ctx.time,
      );
      return edition(db, p.edition);
    }
    if (op === "track") {
      check(ctx.trackedPaths.includes(p.path), "UNAUTHENTICATED");
      const digest = scanFile(ctx.worktree, p.path);
      const old = get(db, "SELECT * FROM tracks WHERE family=?", p.family);
      if (old) {
        check(old.publisher === ctx.actor && old.tree === ctx.worktree && old.path === p.path, "FENCED");
        run(db, "UPDATE tracks SET lease=? WHERE family=?", ctx.lease, p.family);
        return register(db, ctx, "scan", { family: p.family });
      }
      run(
        db,
        "INSERT INTO tracks VALUES(?,?,?,?,?,?,?)",
        p.family,
        ctx.actor,
        ctx.worktree,
        p.path,
        digest,
        0,
        ctx.lease,
      );
      return { family: p.family, digest, coverage: "latest sample" };
    }
    if (op === "scan") {
      const source = get(
        db,
        "SELECT * FROM tracks WHERE family=? AND publisher=? AND lease=?",
        p.family,
        ctx.actor,
        ctx.lease,
      );
      check(source && ctx.trackedPaths.includes(source.path), "UNAVAILABLE");
      const digest = sample(source.tree, source.path);
      if (digest === source.digest)
        return { unchanged: true, coverage: digest ? "latest sample only" : "unavailable" };
      run(db, "UPDATE tracks SET seq=seq+1,digest=? WHERE family=?", digest, p.family);
      const delta = digest
        ? "Tracked bytes changed. Compare before reuse."
        : "Tracked input unavailable. Check before reuse.";
      return change(db, ctx, { family: p.family, expected: head(db, p.family).serial, delta }, "drift");
    }
    return change(
      db,
      ctx,
      p,
      { propose: "proposal", publish: "published", withdrawEdition: "withdrawn", reportChange: "reported" }[op],
    );
  }
  if (op === "inspect") {
    const info = edition(db, p.edition, false);
    if (!info.withdrawn)
      info.bytes = Buffer.from(get(db, "SELECT body FROM editions WHERE edition=?", p.edition).body).toString(
        "base64",
      );
    return info;
  }
  if (op === "compare") {
    const first = edition(db, p.first, false);
    const second = edition(db, p.second, false);
    return {
      first,
      second,
      contentChanged: first.digest !== second.digest,
      closureChanged: canonical(first.dependencies) !== canonical(second.dependencies),
      forward: "unknown",
      backward: "unknown",
    };
  }
  if (op === "resolve" || op === "seal") {
    const pins = closure(db, p.roots);
    if (op === "resolve") return { pins, cut: cut(db) };
    const work = workAt(db, p.work);
    owns(ctx, work);
    check(ctx.tree && ctx.environment, "INCOMPLETE");
    if (p.parent) {
      const parent = get(db, "SELECT work FROM runs WHERE runId=?", p.parent);
      check(parent?.work === p.work, "FENCED");
    }
    for (const pin of pins) {
      const source = get(db, "SELECT * FROM tracks WHERE family=?", pin.family);
      if (source)
        check(source.digest === pin.digest && sample(source.tree, source.path) === source.digest, "DRIFT");
    }
    const runId = uuid();
    const manifest = {
      format: "uc.run/1",
      runId,
      parent: p.parent,
      roots: p.roots,
      project: ctx.projectId,
      work: p.work,
      assignment: work.generation,
      tree: ctx.tree,
      treeId: ctx.treeId,
      environment: ctx.environment,
      verifier: p.verifier,
      pins,
      cut: cut(db),
      policy: ctx.generation,
    };
    const digest = hash(canonical(manifest));
    run(
      db,
      "INSERT INTO runs VALUES(?,?,?,?,?,?)",
      runId,
      p.work,
      ctx.actor,
      canonical(manifest),
      digest,
      ctx.time,
    );
    for (const pin of pins) {
      const serial = head(db, pin.family).serial;
      run(
        db,
        "INSERT INTO xref VALUES(?,?,?,?,?,?,?,?,?,?)",
        p.work,
        pin.family,
        pin.properties,
        pin.edition,
        "sealed",
        "Run dependency",
        runId,
        serial,
        serial,
        serial,
      );
    }
    return { runId, manifest, digest };
  }
  if (op === "resume") {
    const active = loadRun(db, ctx, p.runId);
    return {
      ...active,
      available: active.manifest.pins.map((pin) => ({ family: pin.family, ...head(db, pin.family) })),
    };
  }
  if (op === "adopt") {
    const next = loadRun(db, ctx, p.runId);
    const prior = get(db, "SELECT * FROM attempts WHERE work=?", next.work);
    check((prior?.generation ?? 0) === p.expected && prior?.runId === next.manifest.parent, "FENCED");
    run(
      db,
      "INSERT INTO attempts VALUES(?,?,?) ON CONFLICT(work) DO UPDATE SET runId=excluded.runId,generation=excluded.generation",
      next.work,
      p.runId,
      p.expected + 1,
    );
    return { generation: p.expected + 1, runId: p.runId, revalidate: next.manifest.pins.map((pin) => pin.family) };
  }
  const active = currentAttempt(db, ctx, p);
  const { manifest, digest } = active;
  if (op === "attestConsumption") {
    requireAccess(ctx, "witness");
    const pin = manifest.pins.find((item) => item.edition === p.edition);
    check(pin?.digest === p.observed && digest === p.manifest, "MIXED_PINS");
    run(
      db,
      "INSERT INTO loaded VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      p.runId,
      p.generation,
      ctx.actor,
      p.edition,
      p.observed,
      digest,
      ctx.time,
    );
    run(db, "UPDATE xref SET basis='consumed' WHERE run=? AND edition=?", p.runId, p.edition);
    return { observed: pin.edition, runId: p.runId };
  }
  const loaded = rows(
    db,
    "SELECT edition FROM loaded WHERE runId=? AND generation=? AND participant=? ORDER BY edition",
    p.runId,
    p.generation,
    ctx.actor,
  ).map((r) => r.edition);
  const expected = manifest.pins.map((item) => item.edition).sort();
  check(canonical(loaded) === canonical(expected), "INCOMPLETE");
  const blockers = get(
    db,
    "SELECT 1 FROM exchanges e JOIN changes c USING(changeId) WHERE e.work=? AND e.generation=?" +
      " AND c.state!='proposal' AND (e.disposition IS NULL OR json_extract(e.disposition,'$.disposition')='dispute'" +
      " OR (json_extract(e.disposition,'$.disposition')='migrate' AND c.seq>?)) LIMIT 1",
    active.work,
    manifest.assignment,
    manifest.cut,
  );
  check(!blockers, "REVIEW_REQUIRED");
  if (op === "verifyOutput") {
    requireAccess(ctx, "verify");
    check(
      digest === p.manifest &&
        canonical(p.actualReads.sort()) === canonical(expected) &&
        [manifest.verifier, ...manifest.pins.map((pin) => pin.suite)].every((c) => p.checks.includes(c)),
      "INCOMPLETE",
    );
    const receipt = uuid();
    run(
      db,
      "INSERT INTO tests VALUES(?,?,?,?,?,?,?,?)",
      receipt,
      p.runId,
      p.generation,
      ctx.producer,
      canonical(p),
      cut(db),
      ctx.time + 30000,
      ctx.generation,
    );
    return { receipt, output: p.output };
  }
  requireAccess(ctx, "accept");
  const proof = get(
    db,
    "SELECT * FROM tests WHERE receipt=? AND runId=? AND generation=?",
    p.receipt,
    p.runId,
    p.generation,
  );
  check(proof && proof.cut === cut(db) && proof.epoch === ctx.generation && proof.expires > ctx.time, "FENCED");
  const verified = JSON.parse(proof.outcome);
  check(verified.output === p.output && verified.target === p.target, "FENCED");
  run(db, "INSERT INTO accepted VALUES(?,?,?,?,?)", p.receipt, p.runId, p.generation, p.output, ctx.time);
  return {
    accepted: p.output,
    receipt: p.receipt,
    contractEvidence: { manifest: digest, runId: p.runId, generation: p.generation },
  };
}
