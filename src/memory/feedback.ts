import { z } from "zod";
import { id, opaque, requireThat, sha, stable } from "./base.js";
import { eventKind, type Item, ref } from "./events.js";
import { type ClaimView, Snapshot, usable } from "./projection.js";
import { excerpt, excerptBudget, graphemes, type Vault } from "./vault.js";

export const terms = z
  .array(
    z
      .string()
      .min(1)
      .max(64)
      .refine((s) => /[\p{L}\p{N}]/u.test(s)),
  )
  .max(16);
export const filters = z
  .object({
    terms: terms.default([]),
    kinds: eventKind.array().max(32).optional(),
    session: id.optional(),
    task: id.optional(),
    run: id.optional(),
  })
  .strict();
type Filter = z.infer<typeof filters>;
const expression = (values: string[]) => values.map((s) => '"' + s.replaceAll('"', '""') + '"').join(" OR ");

export function evidence(item: Item) {
  return {
    ref: item.ref,
    session: item.session,
    turn: item.turn,
    kind: item.kind,
    run: item.run,
    task: item.task,
    fidelity: item.fidelity,
    provenance: item.provenance,
    observedAt: item.observed,
    epoch: item.epoch,
    action: item.action,
    range: item.preview === null ? null : [0, Buffer.byteLength(item.preview)],
    text: item.preview,
    links: item.links,
  };
}
export function search(v: Vault, f: Filter, count = 64, scopeOnly = false) {
  const predicates: string[] = [];
  const args: (string | number)[] = [];
  if (f.terms.length) {
    predicates.push("docs MATCH ?");
    args.push(expression(f.terms));
  }
  for (const field of ["session", "task", "run"] as const) {
    if (f[field] !== undefined) {
      predicates.push("e." + field + "=?");
      args.push(f[field]);
    }
  }
  if (f.kinds?.length) {
    predicates.push("e.kind IN (" + f.kinds.map(() => "?").join(",") + ")");
    args.push(...f.kinds);
  }
  if (scopeOnly) {
    predicates.push("json_extract(e.fields,'$.scope')=?");
    args.push(stable(v.scope));
  }
  const where = predicates.length ? " WHERE " + predicates.join(" AND ") : "";
  const from = f.terms.length ? "v.docs JOIN v.events AS e ON e.seq=docs.rowid" : "v.events AS e";
  const rank = f.terms.length ? "bm25(docs)" : "0";
  // Use FTS5's actual token match. Unicode case folding can change string length,
  // and a substring of a longer token need not be a hit. The admission filter
  // rejects literal braces in indexed text. Count original bytes before the marker.
  const match = f.terms.length
    ? `CASE WHEN e.bytes > ${excerptBudget} THEN instr(CAST(highlight(docs,0,'{','') AS BLOB),x'7b') - 1 END`
    : "NULL";
  const rows = v.d.all<{ ref: string; score: number; offset: number | null }>(
    `SELECT e.ref,${rank} AS score,${match} AS offset FROM ${from}${where}
    ORDER BY score, e.ref LIMIT ?`,
    ...args,
    count,
  );
  return rows.map(({ ref: target, score, offset }) => {
    const row = v.get(target);
    const hit = evidence(row);
    if (offset !== null) {
      const raw = v.bytes(row);
      requireThat(offset >= 0 && offset < raw.length && !raw.includes(0x7b), "UNAVAILABLE");
      const body = raw.toString();
      const cluster = graphemes.segment(body).containing(raw.toString("utf8", 0, offset).length);
      requireThat(cluster, "UNAVAILABLE");
      const lo = Buffer.byteLength(body.slice(0, cluster.index));
      hit.text = excerpt(body.slice(cluster.index)) || null;
      hit.range = hit.text === null ? null : [lo, lo + Buffer.byteLength(hit.text)];
    }
    return { ...hit, score };
  });
}
type Hit = ReturnType<typeof search>[number];
export type Tool = { name: string; description: string; tags: string[]; schemaDigest: string };
export type Experiment = {
  tools: Tool[];
  catalog: string;
  treatment: "raw" | "full" | "single" | "corroborated";
  lanes: ("tools" | "evidence")[];
  // Trusted exact resolver, never populated by the model or an archive row.
  bindings?: { key: string; manifest: string; ref: string }[];
  gate?: (sid: string) => "clear" | "hold" | "unknown";
};
const toolKey = (t: Tool) => t.name;
function tools(v: Vault, catalog: Tool[], query: string[]) {
  requireThat(catalog.length <= 512 && new Set(catalog.map(toolKey)).size === catalog.length, "LIMIT");
  if (!query.length) return [...catalog].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 64);
  v.d.exec("CREATE VIRTUAL TABLE temp.cards USING fts5(name,description,tags)");
  try {
    for (const t of catalog) v.d.run("INSERT INTO cards VALUES(?,?,?)", t.name, t.description, t.tags.join(" "));
    return v.d
      .all<{ name: string }>(
        "SELECT name FROM cards WHERE cards MATCH ? ORDER BY bm25(cards,4,1,2),name LIMIT 64",
        expression(query),
      )
      .map((r) => catalog.find((t) => t.name === r.name)!);
  } finally {
    v.d.exec("DROP TABLE temp.cards");
  }
}
function unique<T>(values: T[], key: (t: T) => string) {
  const used = new Set<string>();
  return values.filter((x) => {
    const k = key(x);
    if (used.has(k)) return false;
    used.add(k);
    return true;
  });
}
export function choose<T>(raw: T[], hint: T[], common: T[], key: (x: T) => string, mode: Experiment["treatment"]) {
  const baseline = unique([...common, ...raw], key).slice(0, 8);
  if (!hint.length || mode === "raw") return baseline;
  if (mode === "single") {
    const ranked = hint
      .map((x, i) => {
        const r = raw.findIndex((y) => key(y) === key(x));
        return { x, r, score: (r === -1 ? 0 : 1 / (5 + r)) + 0.25 / (5 + i) };
      })
      .filter(({ x }) => !baseline.some((b) => key(b) === key(x)))
      .sort((a, b) => b.score - a.score || a.r - b.r || key(a.x).localeCompare(key(b.x)));
    if (!ranked.length) return baseline;
    return unique([...common, ...raw.slice(0, 6), ranked[0].x, ...raw], key).slice(0, 8);
  }
  return unique([...common, ...hint, ...raw], key).slice(0, 8);
}
export const suggestion = z
  .object({
    terms,
    catalog: id,
    chosen: ref.optional(),
    explicit: ref.optional(),
    binding: id.optional(),
    tool: id.optional(),
    raw: z.boolean().optional(),
  })
  .strict();

function packet(claims: ClaimView[], snapshot: Snapshot) {
  // Byte budget is conservative for byte-fallback tokenizers. Never cut a claim.
  const rows = [];
  for (const c of claims) {
    const card = {
      ref: c.ref,
      status: c.status,
      subject: c.subject,
      predicate: c.predicate,
      value: c.value,
      check: c.falsifier,
    };
    if (rows.length < 4 && Buffer.byteLength(JSON.stringify([...rows, card])) <= 512) rows.push(card);
  }
  return {
    items: rows,
    omitted: rows.length < claims.length,
    untrusted: true,
    task: snapshot.v.b.task,
    epoch: snapshot.v.stream()?.epoch ?? 0,
  };
}

export function suggest(snapshot: Snapshot, args: z.infer<typeof suggestion>, experiment: Experiment) {
  const v = snapshot.v;
  requireThat(args.catalog === experiment.catalog, "STALE_VIEW");
  const claims = snapshot.newestClaims();
  // Reserve the bounded common packet for the investigator's chosen test.
  // Omitted alternatives stay visible through state(), with no silent vote.
  if (args.chosen) claims.sort((a, b) => Number(b.ref === args.chosen) - Number(a.ref === args.chosen));
  const state = packet(claims, snapshot);
  const active = claims.filter(usable);
  const viable = active.filter((c) => state.items.some((x) => x.ref === c.ref));
  const selected = args.chosen
    ? viable.find((c) => c.ref === args.chosen)
    : viable.length === 1 && active.length === 1
      ? viable[0]
      : undefined;
  const eligible =
    selected &&
    !args.raw &&
    experiment.treatment !== "raw" &&
    !snapshot.incomplete &&
    (experiment.treatment !== "corroborated" || selected.status === "verified");
  const hint = eligible ? selected.terms : [];
  const catalog = experiment.tools;
  const finder = (query: string[]) => search(v, { terms: query }, 64, true);
  let raw = finder(args.terms);
  let route = "raw_search";
  const explicit =
    args.explicit ??
    (args.binding
      ? experiment.bindings?.find((b) => b.key === args.binding && b.manifest === v.scope.manifest)?.ref
      : undefined);
  if (args.explicit || args.binding) {
    route = explicit ? (args.explicit ? "explicit_ref" : "binding_lookup") : "unresolved";
    if (explicit) {
      const e = v.get(explicit);
      if (!args.explicit) requireThat(stable(e.fields.scope) === stable(v.scope), "UNAVAILABLE");
      raw = [{ ...evidence(e), score: 0 }];
    } else raw = [];
  }
  const toolRaw = args.tool ? catalog.filter((t) => t.name === args.tool) : tools(v, catalog, args.terms);
  const counter = snapshot.rows
    .filter(
      (e) =>
        ["measurement", "challenge"].includes(e.kind) &&
        stable(e.fields.scope) === stable(v.scope) &&
        (e.links.some((l) => l.relation === "contradicts") ||
          claims.some(
            (c) =>
              e.fields.fact?.subject === c.subject &&
              e.fields.fact.predicate === c.predicate &&
              e.fields.fact.value !== c.value,
          )),
    )
    .at(-1);
  const common = counter && route === "raw_search" ? [{ ...evidence(counter), score: 0 }] : [];
  const check = counter && !args.tool ? catalog.filter((t) => t.tags.includes("recheck")).slice(0, 1) : [];
  const H =
    hint.length && v.b.rights.includes("evidence") && experiment.lanes.includes("evidence") && route === "raw_search"
      ? finder(hint)
      : [];
  const Htools =
    hint.length && v.b.rights.includes("tools") && experiment.lanes.includes("tools") && !args.tool
      ? tools(v, catalog, hint)
      : [];
  const evidenceKey = (e: Hit) => e.ref;
  const picked = choose(raw, H, common, evidenceKey, experiment.treatment);
  const pickedTools = choose(toolRaw, Htools, check, toolKey, experiment.treatment);
  const before = choose(raw, [], common, evidenceKey, "raw");
  const canonical = choose(toolRaw, [], check, toolKey, "raw");
  const first = before.map(evidenceKey),
    second = picked.map(evidenceKey);
  const prior = canonical.map(toolKey);
  const next = pickedTools.map(toolKey);
  const changed = stable([first, prior]) !== stable([second, next]);
  const basis = changed ? selected?.ref : undefined;
  if (changed && route === "raw_search") route = "conditioned_search";
  const stamp = opaque(v.d.config.secret, [
    v.cut,
    stable(v.scope),
    args,
    experiment.catalog,
    sha(stable(catalog)),
    state,
    first,
    second,
    prior,
    next,
  ]);
  return {
    route,
    basis,
    state,
    stamp,
    items: picked,
    tools: pickedTools,
    raw: { evidence: first, tools: prior },
    displaced: { evidence: first.filter((x) => !second.includes(x)), tools: prior.filter((x) => !next.includes(x)) },
    counter: common[0]?.ref,
    check: check[0]?.name,
    competing: active.length > 1 && !args.chosen,
  };
}
