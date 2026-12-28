import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { type Binding, Desk, id, identifier, integer, label, requireThat, sha, stable, uuid } from "./base.js";
import { Reviews, type Exchange } from "./review.js";

export const digest = z.string().regex(/^[0-9a-f]{64}$/);
const family = z.object({ family: identifier, suite: id, publishers: id.array().max(32).default([]) }).strict();
const artifact = z
  .object({
    family: identifier,
    edition: id,
    format: z.literal(1),
    media: z.enum(["text/plain", "application/json"]),
    content: z
      .string()
      .min(1)
      .max(256 * 1024),
    parents: id.array().max(16).default([]),
    depends: id.array().max(64).default([]),
    semantics: label,
    tests: label.array().min(1).max(16),
  })
  .strict();
const publication = z
  .object({
    family: identifier,
    edition: id,
    expectedSerial: integer,
    reason: label,
    track: id.default("main"),
    publication: id,
    property: label,
    outreach: label.optional(),
    modules: id.array().default([]),
  })
  .strict();
const selector = z
  .object({ family: identifier, track: id.default("main"), edition: id.optional(), serial: integer.optional() })
  .strict();
const sealSpec = z
  .object({
    run: id,
    stream: id,
    parent: id.optional(),
    task: id,
    source: digest,
    environment: id,
    target: id,
    root: selector.array().min(1).max(64),
    policy: id,
    checks: id,
  })
  .strict();
type Family = { id: string; owner: string; suite: string; publishers: string; serial: number };
type Descriptor = Omit<z.infer<typeof artifact>, "content"> & { digest: string; length: number; issuer: string };
type Release = {
  id: string;
  family: string;
  track: string;
  edition: string;
  serial: number;
  issuer: string;
  at: number;
  reason: string;
  kind: string;
  predecessor: string | null;
};
type Pin = {
  family: string;
  edition: string;
  digest: string;
  depends: string[];
  publication: string;
  suite: string;
  serial: number;
};
type Manifest = z.infer<typeof sealSpec> & {
  format: "uc.run/1";
  project: string;
  pins: Pin[];
  issuer: string;
  owner: string;
  generation: number;
};
type Active = { run: string; stream: string; generation: number; attempt: number; owner: string };
const verification = z
  .object({
    run: id,
    attempt: integer,
    manifest: digest,
    actor: id,
    target: id,
    output: z.string().max(256 * 1024),
    actual: z
      .array(z.object({ edition: id, digest }).strict())
      .min(1)
      .max(128),
    suites: id.array(),
    governance: z.literal(true),
    coverage: z.literal(true),
    impactsClear: z.literal(true),
    report: id,
  })
  .strict();
type Proof = Omit<z.infer<typeof verification>, "output"> & { output: string; verifier: string; fence: string };
const readers = ["reader", "publisher", "verifier", "executor", "host", "reporter", "coordinator"] as const;

export class Registry {
  readonly d: Desk;
  readonly reviews: Reviews;
  constructor(d: Desk) {
    this.d = d;
    this.reviews = new Reviews(d);
  }
  private family(name: string) {
    const f = this.d.one<Family>("SELECT * FROM families WHERE id=?", identifier.parse(name));
    requireThat(f, "UNAVAILABLE");
    return f;
  }
  private publisher(b: Binding, name: string) {
    const f = this.family(name);
    requireThat(f.owner === b.actor || JSON.parse(f.publishers).includes(b.actor), "UNAVAILABLE");
    return f;
  }
  create(token: string, key: string, input: z.input<typeof family>) {
    const v = family.parse(input);
    return this.d.command(token, ["publisher"], "registry", key, "create", v, (b) => {
      requireThat(!this.d.one("SELECT 1 FROM families WHERE id=?", v.family), "HEAD_MOVED");
      this.d.run("INSERT INTO families VALUES(?,?,?,?,0)", v.family, b.actor, v.suite, stable(v.publishers));
      return { family: v.family, owner: b.actor };
    });
  }
  stageEdition(token: string, key: string, input: z.input<typeof artifact>) {
    const v = artifact.parse(input);
    return this.d.command(token, ["publisher"], "registry", key, "stage", v, (b) => {
      this.publisher(b, v.family);
      const { content, ...rest } = v;
      requireThat(!this.d.one("SELECT 1 FROM editions WHERE id=?", v.edition), "KEY_REUSED");
      requireThat(new Set(v.depends).size === v.depends.length);
      for (const parent of v.parents) requireThat(this.artifact(parent).descriptor.family === v.family);
      for (const dep of v.depends) requireThat(this.artifact(dep).descriptor.family !== v.family, "MIXED_PINS");
      if (v.media === "application/json") JSON.parse(content);
      const bytes = Buffer.from(content);
      requireThat(bytes.toString() === content && bytes.length <= 256 * 1024, "LIMIT");
      const descriptor = { ...rest, issuer: b.actor, digest: sha(bytes), length: bytes.length };
      this.d.run("INSERT INTO editions VALUES (?,?,?,?)", v.edition, v.family, bytes, stable(descriptor));
      return descriptor;
    });
  }
  private artifact(edition: string) {
    const row = this.d.one<{ family: string; content: Uint8Array; descriptor: string }>(
      "SELECT * FROM editions WHERE id=?",
      id.parse(edition),
    );
    requireThat(row, "UNAVAILABLE");
    const descriptor = JSON.parse(row.descriptor) as Descriptor;
    requireThat(
      descriptor.edition === edition &&
        descriptor.family === row.family &&
        row.content.length === descriptor.length &&
        sha(row.content) === descriptor.digest &&
        descriptor.format === 1,
      "UNAVAILABLE",
    );
    return { descriptor, content: Buffer.from(row.content).toString() };
  }
  inspect(token: string, edition: string) {
    return this.d.tx(() => {
      this.d.auth(token, [...readers], "registry");
      const a = this.artifact(edition);
      const publications = this.d.all<Release>("SELECT * FROM releases WHERE edition=? ORDER BY serial", edition);
      return { ...a, publications, withdrawn: this.withdrawn(edition) };
    });
  }
  compare(token: string, from: string, to: string) {
    const a = this.inspect(token, from);
    const b = this.inspect(token, to);
    requireThat(a.descriptor.family === b.descriptor.family);
    const reports = this.d
      .all<{ details: string }>(
        `SELECT details FROM reports WHERE
      (json_extract(details,'$.producer')=? AND json_extract(details,'$.consumer')=?)
      OR (json_extract(details,'$.producer')=? AND json_extract(details,'$.consumer')=?)`,
        from,
        to,
        to,
        from,
      )
      .map((r) => JSON.parse(r.details));
    return {
      from: a,
      to: b,
      changed: a.descriptor.digest !== b.descriptor.digest,
      directions: [
        { producer: from, consumer: to },
        { producer: to, consumer: from },
      ].map((pair) => ({
        ...pair,
        reports: reports.filter((r) => r.producer === pair.producer && r.consumer === pair.consumer),
      })),
      untested: "unknown",
    };
  }
  testPair(token: string, key: string, producer: string, consumer: string, report: string, passed: boolean) {
    return this.d.command(
      token,
      ["verifier"],
      "registry",
      key,
      "testPair",
      { producer, consumer, report, passed },
      (b) => {
        const p = this.artifact(producer).descriptor;
        const c = this.artifact(consumer).descriptor;
        const data = {
          producer,
          consumer,
          report: id.parse(report),
          passed: z.boolean().parse(passed),
          verifier: b.actor,
          producerDigest: p.digest,
          consumerDigest: c.digest,
          at: this.d.clock(),
        };
        this.d.run("INSERT INTO reports VALUES(?,?)", uuid(), stable(data));
        return data;
      },
    );
  }
  private withdrawn(edition: string) {
    return !!this.d.one("SELECT 1 FROM releases WHERE edition=? AND kind='withdraw'", edition);
  }
  private head(name: string, track: string) {
    return this.d.one<Release>(
      "SELECT * FROM releases WHERE family=? AND track=? AND kind='publish' ORDER BY serial DESC LIMIT 1",
      name,
      track,
    );
  }
  private announcement(v: z.infer<typeof publication>, withdraw: boolean) {
    return {
      change: v.publication,
      family: v.family,
      edition: v.edition,
      property: v.property,
      summary: v.reason,
      severity: withdraw ? ("blocking" as const) : ("advisory" as const),
      producerModules: v.modules,
    };
  }
  previewImpact(token: string, input: z.input<typeof publication>, warnKey?: string) {
    const v = publication.parse(input);
    this.publisher(this.d.auth(token, ["publisher"], "registry", "coordination"), v.family);
    const change = this.announcement(v, false);
    return warnKey
      ? this.reviews.report(token, warnKey, change, v.outreach, true)
      : this.reviews.preview(token, change);
  }
  publish(token: string, key: string, input: z.input<typeof publication>) {
    return this.advance(token, key, publication.parse(input), false);
  }
  withdraw(token: string, key: string, input: z.input<typeof publication>) {
    return this.advance(token, key, publication.parse(input), true);
  }
  private advance(token: string, key: string, v: z.infer<typeof publication>, withdraw: boolean) {
    const kind = withdraw ? "withdraw" : "publish";
    return this.d.command(token, ["publisher"], "registry", key, kind, v, (b) => {
      requireThat(b.rights.includes("coordination"), "UNSUPPORTED");
      const f = this.publisher(b, v.family);
      requireThat(!withdraw || f.owner === b.actor, "UNAUTHENTICATED");
      requireThat(f.serial === v.expectedSerial, "HEAD_MOVED");
      requireThat(!this.withdrawn(v.edition) && this.artifact(v.edition).descriptor.family === f.id, "UNAVAILABLE");
      const prior = this.head(f.id, v.track);
      const serial = f.serial + 1;
      this.d.run(
        "INSERT INTO releases VALUES(?,?,?,?,?,?,?,?,?,?)",
        v.publication,
        f.id,
        serial,
        v.track,
        v.edition,
        b.actor,
        this.d.clock(),
        v.reason,
        kind,
        prior?.id ?? null,
      );
      this.d.run("UPDATE families SET serial=? WHERE id=?", serial, f.id);
      if (!withdraw) this.resolve([{ family: f.id, track: v.track }]);
      const result = this.reviews.record(b.actor, this.announcement(v, withdraw), v.outreach);
      return { ...result, kind, serial, predecessor: prior?.id ?? null, edition: v.edition };
    });
  }
  private resolve(root: z.infer<typeof selector>[]) {
    const pins = new Map<string, Pin>();
    const path = new Set<string>();
    const walk = (r: z.infer<typeof selector>) => {
      const f = this.family(r.family);
      requireThat(r.serial === undefined || f.serial === r.serial, "HEAD_MOVED");
      const pub = r.edition
        ? this.d.one<Release>(
            `SELECT * FROM releases WHERE family=? AND edition=?
        AND kind='publish' ORDER BY serial DESC LIMIT 1`,
            f.id,
            r.edition,
          )
        : this.head(f.id, r.track);
      requireThat(pub && !this.withdrawn(pub.edition), "UNAVAILABLE");
      requireThat(!path.has(f.id), "MIXED_PINS");
      const prior = pins.get(f.id);
      if (prior) {
        requireThat(pub.edition === prior.edition, "MIXED_PINS");
        return;
      }
      requireThat(pins.size < 128, "LIMIT");
      const a = this.artifact(pub.edition).descriptor;
      requireThat(a.family === f.id, "MIXED_PINS");
      path.add(f.id);
      pins.set(f.id, {
        family: f.id,
        edition: a.edition,
        digest: a.digest,
        depends: [...a.depends].sort(),
        publication: pub.id,
        serial: f.serial,
        suite: f.suite,
      });
      for (const edition of a.depends)
        walk({ family: this.artifact(edition).descriptor.family, edition, track: "main" });
      path.delete(f.id);
    };
    for (const selection of root) walk(selection);
    return [...pins.values()].sort((a, b) => (a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
  }
  seal(token: string, key: string, input: z.input<typeof sealSpec>) {
    const v = sealSpec.parse(input);
    return this.d.command(token, ["publisher", "reporter"], "registry", key, "seal", v, (b) => {
      const active = this.d.one<Active>("SELECT * FROM active WHERE stream=?", v.stream);
      requireThat(active ? active.run === v.parent && active.owner === b.actor : !v.parent, "FENCED");
      const work = this.d.one<{ owner: string }>("SELECT owner FROM responsibilities WHERE task=?", v.task);
      requireThat(work?.owner === b.actor && b.rights.includes("coordination"), "UNAVAILABLE");
      requireThat(!this.d.one("SELECT 1 FROM manifests WHERE id=?", v.run), "KEY_REUSED");
      const pins = this.resolve(v.root);
      const manifest: Manifest = {
        ...v,
        format: "uc.run/1",
        project: this.d.config.project,
        issuer: this.d.config.issuer,
        owner: b.actor,
        generation: this.d.generation,
        pins,
      };
      const spec = stable(manifest);
      const hash = sha(spec);
      this.d.run("INSERT INTO manifests VALUES(?,?,?,?)", v.run, spec, hash, b.actor);
      if (!active) this.d.run("INSERT INTO active VALUES(?,?,1,1,?)", v.stream, v.run, b.actor);
      for (const pin of pins)
        this.reviews.bind(
          {
            task: v.task,
            family: pin.family,
            edition: pin.edition,
            kind: "declared",
            property: "sealed dependency",
          },
          v.run,
        );
      return { manifest, digest: hash, active: !active, contractRefs: pins.map((p) => p.family) };
    });
  }
  private manifest(run: string) {
    const row = this.d.one<{ spec: string; digest: string }>("SELECT * FROM manifests WHERE id=?", id.parse(run));
    requireThat(row && sha(row.spec) === row.digest, "UNAVAILABLE");
    const manifest = JSON.parse(row.spec) as Manifest;
    requireThat(manifest.run === run && manifest.issuer === this.d.config.issuer, "UNAVAILABLE");
    return { manifest, digest: row.digest };
  }
  private validate(m: Manifest) {
    const pins = this.resolve(m.pins.map((p) => ({ family: p.family, edition: p.edition, track: "main" })));
    requireThat(pins.length === m.pins.length && pins.every((p, i) => p.digest === m.pins[i].digest), "MIXED_PINS");
    return pins;
  }
  current(run: string, attempt: number) {
    requireThat(this.d.config.features.includes("registry"), "FENCED");
    const result = this.manifest(run);
    const active = this.d.one<Active>("SELECT * FROM active WHERE run=?", run);
    requireThat(active && active.attempt === attempt, "FENCED");
    const pins = this.validate(result.manifest);
    const owner = this.d.one<{ owner: string }>(
      "SELECT owner FROM responsibilities WHERE task=?",
      result.manifest.task,
    );
    requireThat(owner?.owner === active.owner, "FENCED");
    return { ...result, active, pins };
  }
  adopt(token: string, key: string, run: string, generation: number) {
    return this.d.command(token, ["publisher", "reporter"], "registry", key, "adopt", { run, generation }, (b) => {
      const { manifest: m, digest: hash } = this.manifest(run);
      requireThat(m.owner === b.actor && m.parent, "FENCED");
      requireThat(
        b.rights.includes("coordination") &&
          this.d.one("SELECT 1 FROM responsibilities WHERE task=? AND owner=?", m.task, b.actor),
        "FENCED",
      );
      this.validate(m);
      const old = this.manifest(m.parent).manifest;
      const prior = this.d.run(
        `UPDATE active SET run=?,generation=generation+1,attempt=attempt+1
        WHERE stream=? AND owner=? AND generation=? AND run=?`,
        run,
        m.stream,
        b.actor,
        generation,
        m.parent,
      );
      requireThat(prior.changes, "FENCED");
      const changed = new Set(
        old.pins
          .filter((p) => !m.pins.some((n) => n.edition === p.edition && n.digest === p.digest))
          .map((p) => p.edition),
      );
      for (let last = -1; last !== changed.size;) {
        last = changed.size;
        for (const p of old.pins) if (p.depends.some((dep) => changed.has(dep))) changed.add(p.edition);
      }
      return {
        run,
        digest: hash,
        invalidated: [...changed],
        generation: generation + 1,
        attempt: this.d.one<Active>("SELECT * FROM active WHERE run=?", run)!.attempt,
      };
    });
  }
  restart(token: string, key: string, run: string, attempt: number) {
    return this.d.command(token, ["publisher", "reporter"], "registry", key, "restart", { run, attempt }, (b) => {
      const active = this.current(run, attempt).active;
      requireThat(b.actor === active.owner, "FENCED");
      this.d.run("UPDATE active SET attempt=attempt+1 WHERE run=?", run);
      return { run, attempt: attempt + 1 };
    });
  }
  attestConsumption(
    token: string,
    key: string,
    input: { run: string; attempt: number; manifest: string; edition: string; digest: string; property: string },
  ) {
    const v = z
      .object({ run: id, attempt: integer, manifest: digest, edition: id, digest, property: label })
      .strict()
      .parse(input);
    return this.d.command(token, ["executor", "host"], "registry", key, "consume", v, (b) => {
      requireThat(b.run === v.run && b.attempt === v.attempt, "FENCED");
      const current = this.current(v.run, v.attempt);
      requireThat(current.active.owner === b.actor, "FENCED");
      requireThat(current.digest === v.manifest, "MIXED_PINS");
      const p = current.manifest.pins.find((x) => x.edition === v.edition && x.digest === v.digest);
      requireThat(p, "MIXED_PINS");
      const receipt = uuid();
      this.d.run("INSERT INTO loads VALUES(?,?,?,?,?,?)", v.run, v.attempt, b.actor, p.edition, v.digest, receipt);
      this.reviews.bind(
        { task: current.manifest.task, family: p.family, edition: p.edition, property: v.property, kind: "consumed" },
        v.run,
      );
      return { receipt, edition: p.edition, manifest: v.manifest };
    });
  }
  private fence(v: Omit<z.infer<typeof verification>, "output">) {
    const c = this.current(v.run, v.attempt);
    requireThat(c.digest === v.manifest && v.target === c.manifest.target, "FENCED");
    const loaded = this.d.all<{ edition: string; digest: string }>(
      "SELECT edition,digest FROM loads WHERE run=? AND attempt=? AND actor=? ORDER BY edition",
      v.run,
      v.attempt,
      v.actor,
    );
    const actual = [...v.actual].sort((a, b) => (a.edition < b.edition ? -1 : 1));
    requireThat(
      stable(loaded) === stable(actual) &&
        loaded.length === c.pins.length &&
        c.pins.every(
          (p) => actual.some((x) => x.edition === p.edition && x.digest === p.digest) && v.suites.includes(p.suite),
        ) &&
        v.suites.includes(c.manifest.checks),
      "INCOMPLETE",
    );
    const pending = this.d.all<Exchange>(
      `SELECT x.* FROM exchanges x JOIN responsibilities w
      ON x.task=w.task AND x.generation=w.generation JOIN changes c ON x.changeId=c.id
      WHERE x.task=? AND x.decision IS NULL AND c.status='published'`,
      c.manifest.task,
    );
    requireThat(!pending.length, "REVIEW_REQUIRED");
    return sha(stable([c.active, c.pins, this.d.generation]));
  }
  verifyOutput(token: string, key: string, input: z.input<typeof verification>) {
    const v = verification.parse(input);
    return this.d.command(token, ["verifier"], "registry", key, "verify", v, (b) => {
      const proof: Proof = { ...v, output: sha(v.output), verifier: b.actor, fence: this.fence(v) };
      const receipt = uuid();
      this.d.run("INSERT INTO proofs VALUES(?,?,?)", receipt, stable(proof), this.d.clock() + 30_000);
      return { receipt, output: proof.output, manifest: v.manifest };
    });
  }
  commitAcceptance(token: string, key: string, receipt: string, output: string) {
    return this.d.command(token, ["verifier"], "registry", key, "accept", { receipt, output }, (b) => {
      const row = this.d.one<{ proof: string; expires: number }>("SELECT * FROM proofs WHERE id=?", receipt);
      requireThat(row && row.expires > this.d.clock(), "FENCED");
      const p = JSON.parse(row.proof) as Proof;
      requireThat(b.actor === p.verifier && p.output === sha(output) && p.fence === this.fence(p), "FENCED");
      this.d.run("INSERT INTO acceptances VALUES(?,?,?)", receipt, row.proof, this.d.clock());
      return {
        accepted: receipt,
        contractEvidence: { manifest: p.manifest, output: p.output, run: p.run, attempt: p.attempt, report: p.report },
      };
    });
  }
  checkReferences(token: string, key: string, task: string) {
    return this.d.command(token, [...readers], "registry", key, "checkReferences", task, (b) => {
      const w = this.d.one<{ owner: string; generation: number }>(
        "SELECT * FROM responsibilities WHERE task=?",
        id.parse(task),
      );
      requireThat(w && (b.actor === w.owner || b.role === "coordinator"), "UNAVAILABLE");
      const refs = this.d.all<{
        family: string;
        edition: string;
        checked: number;
        reviewed: number;
        since: number;
        run: string;
      }>("SELECT DISTINCT family,edition,checked,reviewed,since,run FROM dependencies WHERE task=?", task);
      return refs.map((ref) => {
        const f = this.d.one<Family>("SELECT * FROM families WHERE id=?", ref.family);
        if (!f) return { ...ref, coverage: "unknown" };
        const records = this.d.all<Release>(
          "SELECT * FROM releases WHERE family=? AND serial>? ORDER BY serial",
          f.id,
          ref.reviewed,
        );
        requireThat(records.length === f.serial - ref.reviewed, "INCOMPLETE");
        let reviewed = ref.reviewed;
        const pending = [];
        for (const r of records) {
          requireThat(r.serial === ref.reviewed + pending.length + 1, "INCOMPLETE");
          const spec = this.d.one<{ spec: string }>("SELECT spec FROM changes WHERE id=?", r.id);
          const recovered = this.reviews.record(
            r.issuer,
            spec
              ? JSON.parse(spec.spec)
              : {
                  change: r.id,
                  family: f.id,
                  edition: r.edition,
                  summary: r.reason,
                  severity: r.kind === "withdraw" ? "blocking" : "advisory",
                },
          );
          const x = recovered.targets.find((t) => t.task === task);
          requireThat(x, "INCOMPLETE");
          const disposition = this.d.one<Exchange>("SELECT * FROM exchanges WHERE id=?", x.exchange)!.decision;
          if (disposition && reviewed === r.serial - 1) reviewed++;
          pending.push({ ...r, exchange: x.exchange, disposition });
        }
        this.d.run(
          "UPDATE dependencies SET checked=?,reviewed=? WHERE task=? AND family=? AND since=? AND run=?",
          f.serial,
          reviewed,
          task,
          f.id,
          ref.since,
          ref.run,
        );
        return {
          ...ref,
          checked: f.serial,
          reviewed,
          records: pending,
          available: this.head(f.id, "main")?.edition,
          withdrawn: this.withdrawn(ref.edition),
          coverage: "recorded publications",
        };
      });
    });
  }
  /** Trusted owner registers a single file, never a checkout or URL supplied by an agent. */
  track(token: string, key: string, familyId: string, path: string) {
    return this.d.command(token, ["publisher"], "registry", key, "track", { familyId, path }, (b) => {
      this.publisher(b, familyId);
      const file = join(b.worktree, identifier.parse(path));
      const hash = this.fileDigest(file);
      const source = uuid();
      this.d.run("INSERT INTO tracked VALUES(?,?,?,?,?,0)", source, familyId, b.actor, file, hash);
      return { source };
    });
  }
  private fileDigest(file: string) {
    requireThat(
      realpathSync(file) === file &&
        !file.includes(sep + ".git" + sep) &&
        statSync(file).isFile() &&
        statSync(file).size <= 1024 * 1024,
      "UNAVAILABLE",
    );
    return sha(readFileSync(file));
  }
  poll(token: string, key: string) {
    return this.d.command(token, ["coordinator"], "coordination", key, "poll", {}, () => {
      const files = this.d.all<{
        id: string;
        family: string;
        actor: string;
        file: string;
        digest: string;
        generation: number;
      }>("SELECT * FROM tracked");
      return files.map((f) => {
        let hash;
        try {
          hash = this.fileDigest(f.file);
        } catch {
          return { source: f.id, coverage: "unavailable" };
        }
        if (hash === f.digest) return { source: f.id, coverage: "latest bytes only" };
        const result = this.reviews.record(f.actor, {
          family: f.family,
          change: f.id + "-" + (f.generation + 1),
          summary: "Tracked input changed outside publication. Compare the draft before use.",
        });
        this.d.run("UPDATE tracked SET digest=?,generation=generation+1 WHERE id=?", hash, f.id);
        return { ...result, source: f.id, coverage: "latest bytes only", unpublished: true };
      });
    });
  }
}
