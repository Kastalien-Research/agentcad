import { createRequire } from "node:module";
import { z } from "zod";
import { canonical, check, id, label, sha } from "./common.js";
import type { Context } from "./control.js";
import type { Event, Vault } from "./vault.js";

export const target = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path
        .split("/")
        .every(
          (p) =>
            p !== "" && p !== "." && p !== ".." && p !== ".git" && p !== ".claude" && !p.startsWith(".env"),
        ),
  );
const resource = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/)
  .refine((s) => !s.includes(".."));
export const source = z
  .object({
    resource,
    revision: id.optional(),
    locator: label.optional(),
    property: label,
    target: target.optional(),
  })
  .strict();
export const grounding = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
  z.object({ status: z.literal("cited"), sources: z.array(source).min(1).max(32) }).strict(),
]);
export type Declaration = z.infer<typeof grounding>;
export type Mapping = { revision: string | null; targets: { key: string; modules: string[] }[] };

type WikiAPI = {
  mapping: (
    tree: string,
    root: string,
    paths: string[],
  ) => { revision: string; source: string; matches: string[][] } | undefined;
};
export function resolveMapping(c: Context, paths: string[]): Mapping {
  let result: ReturnType<WikiAPI["mapping"]>;
  if (c.user.mapper && paths.length) {
    const api = createRequire(import.meta.url)(
      "../../plugins/unicomplex-impact/dist/wiki-engine.cjs",
    ) as WikiAPI;
    result = api.mapping(c.user.tree, c.meta.source, paths);
  }
  const revision = result
    ? sha(canonical([c.meta.project, c.user.tree, result.source, result.revision, c.user.snapshot ?? null]))
    : null;
  return {
    revision,
    targets: paths.map((p, index) => ({ key: sha(p), modules: result?.matches[index] ?? [] })),
  };
}
export function declare(input: Declaration, mapping: Mapping) {
  if (input.status !== "cited") return input;
  return {
    status: input.status,
    sources: input.sources.map((s) => {
      const key = s.target === undefined ? undefined : sha(s.target);
      if (key) check(mapping.targets.some((t) => t.key === key));
      const { target: ignored, ...pointer } = s;
      return { ...pointer, key };
    }),
  };
}

export type Association = {
  row_ref: string;
  action_ref: string | null;
  declaration_ref: string;
  module_ref: string | null;
  mapping_ref: string | null;
  resource_ref: string;
  revision_ref: string | null;
  locator: string | null;
  property: string;
  relation: string;
  result: string;
};
export function actionViews(v: Vault, events: Event[]) {
  const groups = new Map<string, Event[]>();
  const rows = new Map<string, Association>();
  const actions = [];
  const links: Association[] = [];
  for (const e of events) {
    if (e.kind === "curated") {
      const p = JSON.parse(e.payload).curated;
      links.push({
        row_ref: e.eid,
        action_ref: null,
        declaration_ref: v.ref(e.eid),
        module_ref: p.module,
        mapping_ref: p.mapping,
        resource_ref: p.resource,
        revision_ref: p.revision ?? null,
        locator: p.locator ?? null,
        property: p.property,
        relation: "curated",
        result: "unknown",
      });
    }
    if (!e.action) continue;
    if (!groups.has(e.action)) groups.set(e.action, []);
    groups.get(e.action)!.push(e);
  }
  for (const [action, group] of groups) {
    const proposal = group.find((e) => e.kind === "proposal");
    const declarations = group.filter(
      (e) => e.kind === "ground" || (e.kind === "proposal" && JSON.parse(e.payload).grounding),
    );
    const latest = declarations.at(-1);
    const observation = proposal ?? group[0];
    const data = JSON.parse(observation.payload);
    const mapping: Mapping = data.mapping ?? { revision: null, targets: [] };
    const declared = latest && JSON.parse(latest.payload).grounding;
    const outcomes = group.filter((e) =>
      ["verified_result", "test_result", "denied", "error"].includes(e.kind),
    );
    const choices = new Set(outcomes.map((e) => JSON.parse(e.payload).result ?? e.kind));
    const result = choices.size > 1 ? "conflicting" : (choices.values().next().value ?? "unknown");
    const last = outcomes.at(-1);
    actions.push({
      action_ref: action,
      proposal_ref: proposal ? v.ref(proposal.eid) : null,
      declaration_ref: latest ? v.ref(latest.eid) : null,
      grounding_status: declared?.status ?? "unreported",
      result,
      outcome_ref: last ? v.ref(last.eid) : null,
    });
    if (!latest || !declared?.sources) continue;
    for (const s of declared.sources) {
      const match = s.key
        ? mapping.targets.find((t) => t.key === s.key)
        : mapping.targets.length === 1
          ? mapping.targets[0]
          : undefined;
      for (const module of match?.modules.length ? match.modules : [null]) {
        const moduleRef = module && mapping.revision ? module + "@" + mapping.revision : null;
        const key = sha(
          canonical([
            action,
            moduleRef,
            s.resource,
            s.revision ?? null,
            s.locator ?? null,
            s.property,
            "cited",
          ]),
        );
        rows.set(key, {
          row_ref: key,
          action_ref: action,
          declaration_ref: v.ref(latest.eid),
          module_ref: moduleRef,
          mapping_ref: mapping.revision,
          resource_ref: s.resource,
          revision_ref: s.revision ?? null,
          locator: s.locator ?? null,
          property: s.property,
          relation: "cited",
          result,
        });
      }
    }
  }
  return { actions, action_sources: [...rows.values()], module_links: links };
}

const study = z
  .object({
    topics: z.array(id).min(1).max(8),
    mapping: id,
    sizes: z.record(id, z.number().int().positive()),
    tags: z.record(z.array(id)),
    bMilli: z.number().int().min(0).max(1000).default(750),
    complete: z.literal(true),
  })
  .strict();
export function moduleStudy(input: unknown, rows: Association[]) {
  const p = study.parse(input);
  const modules = Object.entries(p.sizes);
  check(modules.length > 0 && modules.length <= 1000, "INCOMPLETE");
  const avg = modules.reduce((sum, [, n]) => sum + n, 0) / modules.length;
  const b = p.bMilli / 1000;
  const topics = [...new Set(p.topics)];
  const population = modules.map(([module, lines]) => {
    const refs = rows.filter(
      (row) => row.module_ref === module + "@" + p.mapping && ["success", "failure"].includes(row.result),
    );
    const all = new Set(refs.map((r) => r.resource_ref));
    const missing = refs.filter(
      (r) => !r.revision_ref || !Object.hasOwn(p.tags, r.resource_ref + "@" + r.revision_ref),
    );
    const counts = topics.map(
      (topic) =>
        new Set(
          refs
            .filter((r) => r.revision_ref && p.tags[r.resource_ref + "@" + r.revision_ref]?.includes(topic))
            .map((r) => r.resource_ref),
        ).size,
    );
    return {
      module,
      lines,
      counts,
      families: all.size,
      unclassified: new Set(missing.map((r) => r.resource_ref)).size,
      citations: refs.map((r) => r.row_ref),
    };
  });
  const df = topics.map((_, i) => population.filter((row) => row.counts[i] > 0).length);
  return population
    .map((row) => {
      const score = row.counts.reduce((total, f, i) => {
        const idf = Math.log1p((population.length - df[i] + 0.5) / (df[i] + 0.5));
        return total + (idf * 2.2 * f) / (f + 1.2 * (1 - b + (b * row.lines) / avg));
      }, 0);
      return {
        ...row,
        topics,
        df,
        avg,
        score,
        share: row.counts.map((f) => (row.families ? f / row.families : null)),
      };
    })
    .sort((a, b) => b.score - a.score || a.module.localeCompare(b.module));
}
