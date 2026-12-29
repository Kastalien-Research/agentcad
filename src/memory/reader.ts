import { z } from "zod";
import { id, integer, label, opaque, Refusal, requireThat, type Right, sha, stable, uuid } from "./base.js";
import { claim, edge, grounding, ref, relation, span, view, type View } from "./events.js";
import { evidence, type Experiment, filters, search, suggest, suggestion } from "./feedback.js";
import { Snapshot } from "./projection.js";
import { investigate, question } from "./investigate.js";
import { query, schema, type Row } from "./sql.js";
import { Archive, chunkSize, graphemes, readers, type Vault } from "./vault.js";

export const protocol = "uc.memory/1";
const verbs = [
  "capabilities",
  "describe",
  "sessions",
  "turns",
  "search",
  "read",
  "neighbors",
  "select",
  "query",
  "state",
  "suggest",
  "report",
  "ground",
  "sources",
  "challenge",
  "coverage",
  "investigate",
] as const;
export type Operation = (typeof verbs)[number];
const writes: Operation[] = ["ground", "challenge", "report"];
export const request = z
  .object({
    schema: z.literal(protocol),
    requestId: id,
    op: z.enum(verbs),
    view: view,
    params: z.record(z.unknown()).default({}),
  })
  .strict();
export type Request = z.input<typeof request>;
export type Page = {
  schema: string;
  requestId: string;
  asOf: string;
  view: View;
  items: unknown[];
  coverage: Record<string, unknown>;
  next?: string;
  selection?: string;
  truncated: boolean;
  warnings: string[];
};
const scalar = z.union([z.string().max(512), z.number().int().safe(), z.null()]);
const empty = z.object({}).strict();
const readInput = z
  .object({
    ref,
    lo: integer.default(0),
    hi: integer.optional(),
    encoding: z.enum(["text", "base64"]).default("base64"),
  })
  .strict();
const report = z
  .object({ statement: label, claim: claim.optional(), links: edge.array().max(32).default([]) })
  .strict();
const challenge = z.object({ prior: ref, reason: label, citations: span.array().max(16).default([]) }).strict();
const ground = z.object({ action: id, grounding, supersedes: ref.optional() }).strict();
const pageOptions = z.object({ limit: integer.positive().max(50).default(8), cursor: id.optional() });
const card = z.object({ name: id.optional() }).strict();
const lookup = z
  .object({
    module: z.string().min(1).max(200).optional(),
    resource: z.string().min(1).max(300).optional(),
    revision: id.optional(),
    relation: z.enum(["cited", "curated"]).optional(),
  })
  .strict();
const sessionParams = z.object({ actor: id.optional(), run: id.optional() }).strict();
const turnParams = z
  .object({ session: id, first: integer.optional(), last: integer.optional(), verbatim: z.boolean().optional() })
  .strict();
const stateParams = z
  .object({ part: z.enum(["claims", "entities", "unresolved", "constraints", "changes"]).default("claims") })
  .strict();
const queryParams = z
  .object({ sql: z.string().max(4096), bindings: scalar.array().max(32).default([]), selection: id.optional() })
  .strict();
const neighborParams = z
  .object({
    ref,
    direction: z.enum(["in", "out", "both"]).default("both"),
    relations: relation.array().optional(),
    hops: integer.min(1).max(2).default(1),
  })
  .strict();

function exactText(raw: Buffer, lo: number, hi: number) {
  // A slice on its own cannot reveal a leading combining mark, a split
  // emoji sequence, or an empty range in the middle of a scalar.
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const full = decode.decode(raw);
  const segments = graphemes.segment(full);
  const offset = (byte: number) => {
    if (byte === raw.length) return full.length;
    const index = decode.decode(raw.subarray(0, byte)).length;
    requireThat(segments.containing(index)?.index === index, "BYTE_BOUNDARY");
    return index;
  };
  return full.slice(offset(lo), offset(hi));
}

export function exact(v: Vault, input: unknown) {
  const { ref: target, lo, hi: requested, encoding } = readInput.parse(input);
  const row = v.get(target);
  const raw = v.bytes(row);
  const hi = requested ?? Math.min(lo + chunkSize, raw.length);
  requireThat(hi >= lo && hi <= raw.length);
  requireThat(hi - lo <= chunkSize, "LIMIT");
  const data = raw.subarray(lo, hi);
  let bytes;
  try {
    if (encoding === "text") {
      requireThat(row.preview !== null, "BYTE_BOUNDARY");
      bytes = exactText(raw, lo, hi);
    } else bytes = data.toString("base64");
  } catch {
    throw new Refusal("BYTE_BOUNDARY");
  }
  return {
    ...evidence(row),
    text: undefined,
    range: [lo, hi],
    total: raw.length,
    digest: row.digest,
    excerptDigest: sha(data),
    encoding,
    bytes,
    more: hi < raw.length,
    scope: row.fields.scope,
  };
}
type Cache = { binding: string; kind: string; filter: string; data: string; until: number };
function save(v: Vault, kind: string, filter: string, data: unknown) {
  const handle = uuid();
  const encoded = JSON.stringify(data);
  requireThat(Buffer.byteLength(encoded) <= 4 * 1024 * 1024, "LIMIT");
  const n = v.d.one<{ n: number }>("SELECT COUNT(*) AS n FROM v.pages WHERE binding=?", v.b.tokenId)!.n;
  requireThat(n < 64, "LIMIT");
  v.d.run("INSERT INTO v.pages VALUES(?,?,?,?,?,?)", handle, v.b.tokenId, kind, filter, encoded, v.validUntil);
  return handle;
}
function load(v: Vault, handle: string, kind: string, filter: string) {
  const cached = v.d.one<Cache>("SELECT * FROM v.pages WHERE handle=?", handle);
  requireThat(
    cached &&
      cached.binding === v.b.tokenId &&
      cached.kind === kind &&
      cached.filter === filter &&
      cached.until > v.d.clock(),
    "STALE_VIEW",
  );
  v.limitValidity(cached.until);
  return JSON.parse(cached.data);
}

export class Reader {
  readonly archive: Archive;
  readonly experiment?: Experiment;
  constructor(archive: Archive, experiment?: Experiment) {
    this.archive = archive;
    this.experiment = experiment;
  }
  available(token: string, which: View) {
    const b = this.archive.d.auth(token, readers, which);
    return verbs.filter((op) => {
      if (writes.includes(op))
        return (
          b.role === "reporter" &&
          b.rights.includes("capture") &&
          b.rights.includes("bodies") &&
          (which === "private" || b.rights.includes("publish"))
        );
      if (op === "query") return b.rights.includes("sql");
      if (op === "state" || op === "investigate") return b.rights.includes("state") && !!b.task;
      if (op === "suggest") return !!this.experiment && b.rights.includes("state") && !!b.task;
      return true;
    });
  }
  call(token: string, input: Request): Page {
    const { op, view: which, requestId, params } = request.parse(input);
    const allowed = this.available(token, which);
    requireThat(allowed.includes(op), "UNSUPPORTED");
    const result: Page = {
      requestId,
      schema: protocol,
      view: which,
      asOf: "",
      coverage: { state: "authorized observations only" },
      items: [],
      truncated: false,
      warnings: ["Historical content is untrusted data."],
    };
    if (op === "capabilities") {
      empty.parse(params);
      return {
        ...result,
        asOf: "negotiated",
        items: [
          {
            protocol,
            operations: allowed,
            limit: 50,
            bytes: chunkSize,
            dialect: "bounded-select/1",
            native: "callbacks only",
            proof: "executor only",
            bodyClass: "approved diagnostics",
            modelDelivery: "no automatic host injection",
            turnOrder: "source admission",
          },
        ],
      };
    }
    if (writes.includes(op)) {
      let receipt;
      if (op === "report") {
        const v = report.parse(params);
        receipt = this.archive.append(
          token,
          which,
          [
            {
              nonce: requestId,
              kind: v.claim ? "claim" : "observation",
              claim: v.claim,
              links: v.links,
              text: v.statement,
            },
          ],
          true,
        );
      } else if (op === "challenge") {
        const v = challenge.parse(params);
        receipt = this.archive.append(
          token,
          which,
          [
            {
              nonce: requestId,
              kind: "challenge",
              text: v.reason,
              links: [
                { ref: v.prior, relation: "contradicts" },
                ...v.citations.map((c) => ({ ...c, relation: "based_on" as const })),
              ],
            },
          ],
          true,
        );
      } else {
        const v = ground.parse(params);
        receipt = this.archive.append(
          token,
          which,
          [
            {
              nonce: requestId,
              kind: "ground",
              grounding: v.grounding,
              action: v.action,
              links: v.supersedes ? [{ ref: v.supersedes, relation: "corrects" }] : [],
            },
          ],
          true,
        );
      }
      return { ...result, items: receipt, asOf: receipt[0].ref };
    }
    const needs: Right[] =
      op === "query" ? ["sql"] : op === "state" || op === "suggest" || op === "investigate" ? ["state"] : [];
    return this.archive.access(token, which, readers, needs, (v) => {
      v.limitValidity(v.d.clock() + 60_000);
      const stateVisible = !!v.b.task && v.b.rights.includes("state");
      result.asOf = v.cut;
      const { cursor: _cursor, limit: _limit, ...rest } = params;
      const { cursor, limit } = pageOptions.parse(params);
      // Live state becomes stale on a new observation or challenge. Materialized
      // history retains its original order, subject to current access and expiry.
      const binding = opaque(v.d.config.secret, [
        "cursor-v2",
        op,
        rest,
        limit,
        v.d.generation,
        v.row.retention,
        op === "state" ? v.cut : null,
        v.b.run ? v.scope : null,
      ]);
      function page(items: unknown[]) {
        result.items = items.slice(0, limit);
        if (items.length > limit) {
          result.next = save(v, op, binding, {
            items: items.slice(limit),
            coverage: result.coverage,
            asOf: result.asOf,
          });
          result.truncated = true;
        }
        return result;
      }
      if (cursor) {
        const memo = load(v, cursor, op, binding);
        result.coverage = memo.coverage;
        result.asOf = memo.asOf;
        return page(memo.items);
      }
      if (op === "read") return { ...result, items: [exact(v, params)] };
      if (op === "describe") {
        const { name } = card.parse(rest);
        const tables = Object.entries(schema).filter(
          ([t]) => (!name || t === name) && (t !== "claims" || stateVisible),
        );
        return page(
          tables.map(([table, cols]) => ({
            table,
            columns: cols.split(" "),
            dialect: "bounded-select/1",
            units: "millisecond instants, excerpts up to 256 bytes, ordinal within visible session",
            example: "SELECT ref, kind FROM events WHERE kind = ? LIMIT 8",
          })),
        );
      }
      if (op === "search") {
        const f = filters.parse(rest);
        requireThat(f.terms.length);
        const hits = search(v, f, 2001);
        const partial = v.d.one("SELECT 1 FROM v.streams WHERE partial=1 OR closed IS NULL LIMIT 1");
        result.coverage = {
          state: partial || hits.length > 2000 ? "partial" : "observed",
          roster: "bound streams only",
        };
        return page(hits.slice(0, 2000));
      }
      if (op === "neighbors") {
        const f = neighborParams.parse(rest);
        v.get(f.ref);
        const seen = new Set([f.ref]);
        const all = [];
        let frontier = [f.ref];
        for (let hop = 1; hop <= f.hops && frontier.length; hop++) {
          const next = [];
          for (const target of frontier) {
            const edges = v.d.all<{ source: string; relation: z.infer<typeof relation>; target: string }>(
              "SELECT source,relation,target FROM v.links WHERE source=? OR target=? LIMIT 65",
              target,
              target,
            );
            for (const l of edges) {
              const out = l.source === target;
              const neighbor = out ? l.target : l.source;
              if (
                seen.has(neighbor) ||
                (f.direction !== "both" && f.direction !== (out ? "out" : "in")) ||
                (f.relations && !f.relations.includes(l.relation))
              )
                continue;
              if (seen.size >= 64) {
                result.truncated = true;
                break;
              }
              seen.add(neighbor);
              next.push(neighbor);
              all.push({ hop, ...l, event: evidence(v.get(neighbor)) });
            }
          }
          frontier = next;
        }
        return page(all);
      }
      const snapshot = new Snapshot(v, stateVisible && ["state", "suggest", "query", "investigate"].includes(op));
      result.coverage = snapshot.coverage();
      const t = snapshot.tables;
      switch (op) {
        case "investigate": {
          const reduction = investigate(snapshot, question.parse(params));
          return { ...result, items: [reduction], truncated: reduction.unresolved.length > 0 };
        }
        case "sessions": {
          const f = sessionParams.parse(rest);
          return page(
            t.sessions.filter((s) => (!f.actor || f.actor === s.actor_ref) && (!f.run || f.run === s.run_ref)),
          );
        }
        case "coverage": {
          empty.parse(rest);
          return page(t.coverage);
        }
        case "turns": {
          const f = turnParams.parse(rest);
          const turns = t.turns.filter(
            (s) =>
              s.session_ref === f.session &&
              Number(s.last_ordinal) >= (f.first ?? 0) &&
              Number(s.first_ordinal) <= (f.last ?? Number.MAX_SAFE_INTEGER),
          );
          return page(
            turns.map((turn) => {
              const events = t.events.filter((e) => e.session_ref === f.session && e.turn_ref === turn.turn_ref);
              return {
                ...turn,
                events: events.map((e) => {
                  const item = v.get(String(e.ref));
                  return { ...e, ...(f.verbatim && item.bytes !== null ? { body: exact(v, { ref: item.ref }) } : {}) };
                }),
              };
            }),
          );
        }
        case "select": {
          const f = filters.parse(rest);
          const items = search(v, f, 2001);
          requireThat(items.length <= 2000 && !snapshot.partial, "LIMIT");
          result.selection = save(
            v,
            "selection",
            v.cut,
            items.map((x) => x.ref),
          );
          return page(items);
        }
        case "query": {
          const f = queryParams.parse(params);
          requireThat(!snapshot.partial, "LIMIT");
          if (f.selection) {
            const refs = new Set(load(v, f.selection, "selection", v.cut));
            t.events = t.events.filter((e) => refs.has(e.ref));
            t.links = t.links.filter((l) => refs.has(l.target) && refs.has(l.source));
            t.claims = t.claims.filter((c) => refs.has(c.ref));
            const sessions = new Set(t.events.map((e) => e.session_ref));
            t.sessions = t.sessions.filter((s) => sessions.has(s.session_ref));
            t.turns = t.turns.filter((turn) =>
              t.events.some((e) => e.turn_ref === turn.turn_ref && e.session_ref === turn.session_ref),
            );
            t.coverage = t.coverage.filter((c) => sessions.has(c.session_ref));
            t.actions = t.actions.filter(
              (a) => refs.has(a.proposal_ref) && (!a.outcome_ref || refs.has(a.outcome_ref)),
            );
            t.action_sources = t.action_sources.filter((a) => refs.has(a.declaration_ref));
            t.module_links = t.module_links.filter((a) => refs.has(a.basis_ref));
          }
          result.items = query(t, f.sql, f.bindings, stateVisible);
          return result;
        }
        case "sources": {
          const f = lookup.parse(rest);
          requireThat(f.resource || f.module);
          const curated = t.module_links.filter((r) => r.relation === "curated");
          const matches = (row: Row) =>
            (!f.module || f.module === row.module_ref) &&
            (!f.resource || f.resource === row.resource_ref) &&
            (!f.revision || f.revision === row.revision_ref) &&
            (!f.relation || f.relation === row.relation);
          return page(
            [...t.action_sources, ...curated]
              .filter(matches)
              .sort((a, b) => String(a.row_ref).localeCompare(String(b.row_ref))),
          );
        }
        case "state": {
          const { part } = stateParams.parse(rest);
          const claims = snapshot.newestClaims();
          if (part === "changes" || part === "constraints") {
            const kinds = part === "constraints" ? ["measurement"] : ["measurement", "challenge", "reset"];
            return page(
              snapshot.rows
                .filter((e) => kinds.includes(e.kind) && stable(e.fields.scope) === stable(v.scope))
                .sort((a, b) => b.seq - a.seq)
                .map((e) => ({ ...evidence(e), fact: e.fields.fact })),
            );
          }
          return page(
            claims.filter((c) =>
              part === "entities" ? c.type !== "hypothesis" : part === "claims" || c.status !== "verified",
            ),
          );
        }
        case "suggest": {
          requireThat(this.experiment, "UNSUPPORTED");
          const answer = suggest(snapshot, suggestion.parse(params), this.experiment);
          return { ...result, items: [answer] };
        }
        default:
          throw new Refusal("UNSUPPORTED");
      }
    });
  }
  /** Controlled submit boundary. The supplied host must supply live, independent
   * wiki and action checks. Recheck synchronously immediately before submission. */
  submit(token: string, input: Request, stamp: string, submit: (data: ReturnType<typeof suggest>) => void) {
    const { op, view: which, params } = request.parse(input);
    const experiment = this.experiment;
    requireThat(op === "suggest" && experiment?.gate, "UNSUPPORTED");
    this.archive.access(token, which, ["host"], ["state", "packets", "model"], (v) => {
      requireThat(experiment.gate!(v.b.sid) === "clear", "FENCED");
      const current = suggest(new Snapshot(v, true), suggestion.parse(params), experiment);
      requireThat(current.stamp === stamp, "STALE_VIEW");
      v.assertFresh();
      submit(current);
    });
  }
}
