// A separate, optional experiment on a frozen, explicitly measured population.
// The authority supplies the file inventory revision, measured line counts,
// source dictionary and final admitted record. No crawler or inferred sizes.
import { check, canonical, digest, hash, id, ids, integer, name, schema, z } from "./primitives.mjs";

export const sampleSchema = schema({
  mapping: digest,
  snapshot: id,
  inventory: id,
  complete: z.literal(true),
  through: z.string().max(400).startsWith("ucmem://local/"),
  modules: z
    .array(schema({ module: name, lines: integer.positive() }))
    .min(1)
    .max(128),
  dictionary: z
    .array(schema({ resource: z.string().min(1).max(180), revision: id, family: id.optional(), tags: ids }))
    .max(1024),
});
export const topicSchema = schema({
  topics: ids.min(1).max(8),
  relation: z.enum(["cited", "curated"]).default("cited"),
  normalization: z.enum(["none", "half", "standard"]).default("standard"),
});

export function rankTopics(sample, population, query) {
  const modules = new Map(
    sample.modules.map((item) => [
      item.module + "@" + sample.mapping,
      { module: item.module + "@" + sample.mapping, lines: item.lines, families: new Map(), evidence: new Set() },
    ]),
  );
  check(modules.size === sample.modules.length, "INCOMPLETE");
  const tags = new Map();
  for (const source of sample.dictionary) {
    const key = canonical([source.resource, source.revision]);
    check(!tags.has(key), "INCOMPLETE");
    tags.set(key, source);
  }
  const topics = [...new Set(query.topics)];
  for (const row of population) {
    const entry = modules.get(row.module_ref);
    check(entry && row.revision_ref, "INCOMPLETE");
    const source = tags.get(canonical([row.resource_ref, row.revision_ref]));
    const family = source?.family ?? row.resource_ref;
    if (!entry.families.has(family)) entry.families.set(family, { tags: new Set(), unknown: false });
    const support = entry.families.get(family);
    if (!source) support.unknown = true;
    for (const tag of source?.tags ?? []) support.tags.add(tag);
    entry.evidence.add(row.row_ref);
  }
  const n = modules.size;
  const avgL = [...modules.values()].reduce((sum, entry) => sum + entry.lines, 0) / n;
  const k = 1.2;
  const b = { none: 0, half: 0.5, standard: 0.75 }[query.normalization];
  const count = (item, tag) => [...item.families.values()].filter((f) => f.tags.has(tag)).length;
  const parameters = topics.map((topic) => {
    const df = [...modules.values()].filter((item) => count(item, topic) > 0).length;
    return { topic, df, idf: Math.log1p((n - df + 0.5) / (df + 0.5)) };
  });
  const items = [...modules.values()].map((item) => {
    const D = item.families.size;
    const counts = parameters.map(({ topic, idf }) => {
      const f = count(item, topic);
      return {
        topic,
        f,
        share: D ? f / D : null,
        contribution: (idf * (k + 1) * f) / (f + k * (1 - b + (b * item.lines) / avgL)),
      };
    });
    return {
      module: item.module,
      lines: item.lines,
      D,
      counts,
      perThousand: (D * 1000) / item.lines,
      unclassified: [...item.families.values()].filter((f) => f.unknown).length,
      evidence: [...item.evidence].sort(),
      score: counts.reduce((s, row) => s + row.contribution, 0),
    };
  });
  items.sort((a, b) => b.score - a.score || (a.module < b.module ? -1 : 1));
  return { items, parameters, k, b, avgL, n, sample: hash(canonical(sample)), purpose: "investigation only" };
}

export function topics(v, ctx, tables, query) {
  const sample = ctx.topicSample;
  check(sample && sample.snapshot === ctx.tree, "UNAVAILABLE");
  const latest = v.get("SELECT ref FROM @.events ORDER BY seq DESC LIMIT 1");
  check(latest?.ref === sample.through && !v.meta.retention, "STALE_VIEW");
  if (query.relation === "curated") {
    return rankTopics(
      sample,
      tables.module_links.filter((row) => row.relation === "curated"),
      query,
    );
  }
  const executed = new Set();
  for (const action of tables.actions) {
    if (action.result === "denied") continue;
    check(
      action.proposal_ref &&
        action.executed &&
        ["cited", "none"].includes(action.grounding_status) &&
        action.snapshot === sample.snapshot &&
        action.result !== "conflicting",
      "INCOMPLETE",
    );
    executed.add(action.action_ref);
  }
  check(!tables.coverage.length, "INCOMPLETE");
  return rankTopics(
    sample,
    tables.action_sources.filter((item) => executed.has(item.action_ref)),
    query,
  );
}
