import { z } from "zod";
import {
  audience, check, decode, digest, execute, id, integer, keyed, loadProfile, MemoryError, once,
  requirePermission, row, transact, uid, type Audience, type Binding, type Data, type Permission,
  type Profile, type Session,
} from "./core.js";
import {
  admit, capture, checkGrounding, ref, reports, safeText, scope, type Admitted, type Fields,
} from "./event.js";
import { page } from "./reader.js";
import { operations, registryCall, registryReads } from "./registry.js";
import { Vaults, type Vault } from "./vault.js";

export const wire = "uc.memory/1";
const request = z.object({
  schema: z.literal(wire), requestId: id, op: id, params: z.record(z.unknown()).default({}),
  audience: audience.default("private"), view: digest.optional(),
}).strict();
export type Request = z.input<typeof request>;

const reads = ["describe", "sessions", "turns", "search", "select", "read", "coverage", "neighbors",
  "sources", "investigate", "suggest"];
export const agentMutations = ["report", "ground", "challenge", "send", "reference"];
const privileges: Record<string, Permission> = {
  report: "report", ground: "report", challenge: "report", associate: "curate",
  query: "sql", state: "state", packet: "packet", modules: "rank", capture: "capture",
  publishEvent: "share", withdraw: "erase", suppress: "erase", purge: "erase", exposure: "exposure",
};

export function catalog(binding: Binding, trusted: boolean) {
  trusted &&= binding.destination !== "model";
  const allowed = (p: Permission) => binding.permissions.includes(p);
  const available = ["capabilities"];
  if (allowed("read")) available.push(...reads);
  if (allowed("coordinate")) available.push(...registryReads);
  for (const [op, p] of Object.entries(operations)) {
    if (allowed(p) && (trusted || agentMutations.includes(op))) available.push(op);
  }
  for (const [op, p] of Object.entries(privileges)) {
    if (!allowed(p)) continue;
    if (trusted || agentMutations.includes(op) || (allowed("read") && ["query", "state", "packet", "modules"].includes(op))) available.push(op);
  }
  return available;
}

function capabilities(s: Session, trusted: boolean) {
  const b = s.binding;
  return {
    protocol: wire, operations: catalog(b, trusted),
    audiences: b.permissions.includes("team") ? ["private", "project"] : ["private"],
    classes: b.classes, host: b.host, child: Boolean(b.child), destination: b.destination,
    catalog: b.permissions.includes("tools") ? keyed(s.project.key, b.catalog) : undefined,
    limits: { page: 50, read: 65536, snapshot: 2000, sql: 4096, body: 8388608 },
    coverage: "launcher observations only. Native hook attempts cannot prove execution. No transcript or reasoning collection.",
    native: { fields: ["session_id", "agent_id", "turn_id or prompt_id", "tool_name", "tool_use_id",
      "parent_tool_use_id", "tool_input.file_path", "source", "is_interrupt"],
      unavailable: ["raw tool inputs", "hook bodies", "model internals", "execution from PostToolUse",
        "session end from Stop", "parent linkage without parent_tool_use_id"] },
    grounding: ["proposal", "correction"], dialect: "uc.select/1", stateDelivery: "explicit pull only",
    autoInjection: false, networkSharing: false,
  };
}

function report(v: Vault, op: string, raw: unknown, nonce: string) {
  const s = v.s;
  requirePermission(s, "body");
  check(s.binding.classes.includes(op), "UNSUPPORTED");
  const event: Admitted = { kind: op, provenance: op === "associate" ? "maintainer" : "agent",
    fields: scope(s), edges: [], fidelity: "metadata" };
  const f = event.fields;
  if (op === "report") {
    const a = reports.report.parse(raw);
    if (a.claim) {
      f.claim = a.claim;
      event.kind = "claim";
      if (a.claim.supersedes) {
        const prior = v.requireEvent(a.claim.supersedes);
        check(prior.kind === "claim" && prior.actor === v.actor, "UNAVAILABLE");
        event.edges.push({ relation: "supersedes", target: prior.ref });
      }
    }
    for (const source of [...a.citations, ...(a.claim?.evidence ?? [])]) {
      const record = v.requireEvent(source.ref);
      if (source.range) check(record.nbytes !== null && source.range[0] <= source.range[1] && source.range[1] <= record.nbytes);
      event.edges.push({ relation: "based_on", target: source.ref });
    }
    safeText(a.statement);
    event.bytes = Buffer.from(a.statement);
  } else if (op === "challenge") {
    const a = reports.challenge.parse(raw);
    const prior = v.requireEvent(a.claim);
    check(prior.kind === "claim" && JSON.parse(prior.data).scope === f.scope, "UNAVAILABLE");
    safeText(a.reason);
    f.review = prior.ref;
    event.edges.push({ target: prior.ref, relation: "challenges" });
    for (const c of a.citations) event.edges.push({ target: c.ref, relation: "based_on" });
    event.bytes = Buffer.from(a.reason);
  } else if (op === "ground") {
    const a = reports.ground.parse(raw);
    const e = v.requireEvent(a.proposal);
    const proposal: Fields = JSON.parse(e.data);
    check(e.kind === "proposal" && e.stream === v.stream, "UNAVAILABLE");
    checkGrounding(proposal, a.grounding);
    f.action = proposal.action;
    f.grounding = a.grounding;
    f.supersedes = a.supersedes;
    const current = row<{ ref: string }>(s.db, `SELECT ref FROM ${v.name}.events WHERE stream=? AND
      json_extract(data,'$.action')=? AND json_extract(data,'$.grounding') IS NOT NULL AND veto IS NULL
      ORDER BY seq DESC LIMIT 1`, v.stream, proposal.action!);
    check(a.supersedes === current?.ref, "FENCED");
    check(a.supersedes || !proposal.grounding);
    if (a.supersedes) {
      const old = v.requireEvent(a.supersedes);
      check(old.stream === v.stream && !old.veto && JSON.parse(old.data).action === f.action &&
        JSON.parse(old.data).grounding, "UNAVAILABLE");
      event.edges.push({ relation: "supersedes", target: old.ref });
    }
    event.edges.push({ relation: "annotates", target: a.proposal });
  } else {
    const a = reports.associate.parse(raw);
    f.curated = { source: a.source, module: a.module, revision: a.revision };
    if (a.supersedes) {
      check(v.requireEvent(a.supersedes).kind === "associate", "UNAVAILABLE");
      f.supersedes = a.supersedes;
      event.edges.push({ relation: "supersedes", target: a.supersedes });
    }
  }
  if (event.bytes) event.fidelity = "exact";
  return v.append(event, "agent-" + nonce, nonce);
}

function record(s: Session, vaults: Vaults, op: string, args: Data, nonce: string, view: Audience) {
  if (op === "capture") {
    const input = capture.parse(args);
    const draft = admit(s, input);
    if (!input.private && input.kind === "proposal" && input.grounding?.status === "cited") {
      for (const source of input.grounding.sources) {
        for (const approved of s.binding.references.filter(r =>
          r.family === source.resource && r.edition === source.revision)) {
          const record = { work: approved.work, family: approved.family, edition: approved.edition,
            property: source.property, kind: "cited", evidence: input.action };
          registryCall(s, "reference", record, keyed(s.project.key, record));
        }
      }
    }
    const local = vaults.use("private").append(draft, "capture-" + input.native, nonce, input.position, input.through);
    const standing = !input.private && s.binding.permissions.includes("standing") && s.binding.shared.includes(input.kind);
    return { ...local, publication: standing ? vaults.release(local.ref) : undefined };
  }
  if (op === "purge") {
    vaults.use("private");
    vaults.use("project");
    return { reconciled: true };
  }
  if (op === "suppress") {
    const a = z.object({ native: id }).strict().parse(args);
    const vault = vaults.use("private");
    const prior = vault.suppress("capture-" + a.native);
    if (prior) vaults.remove(vault, [prior]);
    return { withheld: true };
  }
  if (op === "withdraw") {
    const a = z.object({ ref }).strict().parse(args);
    const v = vaults.use(view);
    if (view === "project") requirePermission(s, "team");
    return once(s, op, nonce, [view, a], () => {
      const e = v.requireEvent(a.ref);
      check(e.actor === v.actor, "UNAVAILABLE");
      vaults.remove(v, [e.ref]);
      return { withdrawn: true, physicalReclamation: "unverified" };
    });
  }
  if (op === "publishEvent") {
    const a = z.object({ ref }).strict().parse(args);
    const e = vaults.use("private").requireEvent(a.ref);
    check(e.actor === vaults.use("private").actor, "UNAVAILABLE");
    return { ref: vaults.release(a.ref) };
  }
  if (op === "exposure") {
    const a = z.object({ request: id, attempt: id, packet: digest,
      stage: z.enum(["offered", "included", "submitted", "unknown"]) }).strict().parse(args);
    return once(s, op, nonce, a, () => {
      s.db.exec("CREATE TABLE IF NOT EXISTS exposure(id TEXT PRIMARY KEY, witness TEXT, stamp INTEGER, data TEXT)");
      const key = uid();
      execute(s.db, "INSERT INTO exposure VALUES(?,?,?,?)", key, s.binding.key, s.now, JSON.stringify(a));
      return { receipt: key };
    });
  }
  if (view === "project") requirePermission(s, "team", "share");
  return report(vaults.use(view), op, args, nonce);
}

export function dispatch(s: Session, value: unknown, trusted = false) {
  const req = request.parse(value);
  const { op, requestId, audience: target, params } = req;
  check(catalog(s.binding, trusted).includes(op), "UNSUPPORTED");
  const header = { requestId, schema: wire, asOf: s.now };
  if (op === "capabilities") return { ...header, items: [capabilities(s, trusted)] };
  if (registryReads.includes(op) || Object.hasOwn(operations, op)) {
    const result = registryCall(s, op, params, requestId);
    return { ...header, items: Array.isArray(result) ? result : [result] };
  }
  const vaults = new Vaults(s);
  if (req.view) check(vaults.read(target).cut() === req.view, "STALE_VIEW");
  const response = reads.includes(op) || ["query", "state", "packet", "modules"].includes(op)
    ? page(vaults.read(target), op, params)
    : { items: [record(s, vaults, op, params, requestId, target)] };
  vaults.fresh();
  check(Buffer.byteLength(JSON.stringify(response)) < 1024 * 1024, "LIMIT");
  return { ...header, ...response };
}

export class Broker {
  constructor(private readonly profile: Profile, readonly cwd: string, private readonly clock = Date.now) {}
  static open(file: string, cwd: string) { return new Broker(loadProfile(file), cwd); }
  call(req: Request, trusted = false) {
    return transact(this.profile, this.cwd, s => dispatch(s, req, trusted), this.clock);
  }
  // One local stdio session per binding. The host chooses the process role.
  handle(line: string, trusted = false) {
    try { return this.call(decode(line) as Request, trusted); }
    catch (error) { return failure(error); }
  }
}

export function failure(e: unknown) {
  return { schema: wire, error: e instanceof MemoryError ? e.code :
    ((e instanceof z.ZodError || e instanceof SyntaxError) ? "INVALID" : "UNAVAILABLE") };
}
