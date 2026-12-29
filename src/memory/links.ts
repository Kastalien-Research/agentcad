import { type Data, canonical, hash, id, integer, list, object, requireThat } from "./kernel.js";
import type { Vault } from "./vault.js";

export function actionTables(v: Vault, events: Data[]) {
  const groups = new Map<string, Data[]>();
  const actions: Data[] = [];
  const sources = new Map<string, Data>();
  const curated: Data[] = [];
  for (const e of events) {
    if (e.action) {
      if (!groups.has(e.action)) groups.set(e.action, []);
      groups.get(e.action)!.push(e);
    }
    if (e.kind === "association") {
      const f = JSON.parse(e.fields);
      curated.push({ row_ref: e.eid, module_ref: f.module, resource_ref: f.resource, revision_ref: f.revision,
        relation: "curated", basis_ref: v.ref(e.eid), mapping_ref: f.module.split("@")[1] ?? null });
    }
  }
  for (const [action, group] of groups) {
    const proposal = group.find(e => e.kind === "proposal");
    if (!proposal) continue;
    const latest = group.filter(e => e.kind === "ground" || e.kind === "proposal").at(-1)!;
    const { grounding } = JSON.parse(latest.fields);
    const { targets } = JSON.parse(proposal.fields) as { targets: Data[] };
    const outcomes = group.filter(e => ["test_result", "effect", "denied"].includes(e.kind));
    const states = new Set(outcomes.map(e => e.kind === "denied" ? "denied" : JSON.parse(e.fields).result));
    const result = states.size > 1 ? "conflicting" : [...states][0] ?? "unknown";
    const decl = grounding.status === "unreported" ? null : v.ref(latest.eid);
    actions.push({ action_ref: action, proposal_ref: v.ref(proposal.eid), declaration_ref: decl,
      grounding_status: grounding.status, result, outcome_ref: outcomes.length ? v.ref(outcomes.at(-1)!.eid) : null });
    for (const source of grounding.sources) {
      const target = source.target ? targets.find(t => t.hash === source.target) : targets.length === 1 ? targets[0] : null;
      for (const module of target?.modules.length ? target.modules : [null]) {
        const row = { module_ref: module, action_ref: action, declaration_ref: decl, resource_ref: source.resource,
          revision_ref: source.revision, property: source.property, locator: source.locator, relation: "cited", result,
          resolution: source.resolution };
        const row_ref = hash(canonical(row));
        sources.set(row_ref, { ...row, row_ref });
      }
    }
  }
  return { actions, action_sources: [...sources.values()], module_links: curated };
}

export function topicStudy(rows: Data[], input: Data) {
  const p = object(input, "topics sizes tags complete bPercent");
  requireThat(p.complete === true, "INCOMPLETE");
  const topics = [...new Set(list(p.topics, id, 8))];
  const sizes = Object.entries(object(p.sizes));
  const dictionary = object(p.tags);
  const n = sizes.length;
  requireThat(n && topics.length && rows.every(r => !r.module_ref || Object.hasOwn(p.sizes, r.module_ref)), "INCOMPLETE");
  const average = sizes.reduce((sum, [, lines]) => sum + integer(lines, 1), 0) / n;
  const b = integer(p.bPercent ?? 75, 0, 100) / 100;
  const modules = sizes.map(([m, lines]) => {
    const links = rows.filter(r => r.module_ref === m && r.relation === "cited" && ["success", "failure"].includes(r.result));
    const families = new Set(links.map(r => r.resource_ref));
    const tags = (r: Data) => list(dictionary[r.resource_ref + "@" + r.revision_ref] ?? [], id);
    const unknown = new Set(links.filter(r => !tags(r).length).map(r => r.resource_ref));
    const counts = topics.map(topic => new Set(links.filter(r => tags(r).includes(topic)).map(r => r.resource_ref)).size);
    return { module: m, lines, counts, distinct: families.size, unclassified: unknown.size, citations: links.map(r => r.row_ref) };
  });
  const df = topics.map((_, i) => modules.filter(m => m.counts[i]).length);
  return modules.map(m => ({
    ...m, topics, df, n, average,
    share: m.counts.map(f => m.distinct ? f / m.distinct : null),
    score: m.counts.reduce((sum, f, i) => sum + Math.log(1 + (n - df[i] + 0.5) / (df[i] + 0.5))
      * 2.2 * f / (f + 1.2 * (1 - b + b * m.lines / average)), 0),
  })).sort((x, y) => y.score - x.score || x.module.localeCompare(y.module));
}
