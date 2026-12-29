import { history } from "./history.mjs";
import { columns, evaluate, project, querySchemas, sources } from "./projection.mjs";
import { feedback, graph, graphSchemas } from "./graph.mjs";
import { intake, journalSchemas } from "./journal.mjs";
import { topics, topicSchema } from "./topics.mjs";
import { investigate, investigateSchema } from "./investigate.mjs";
import { check } from "./primitives.mjs";

export function memory() {
  return history({
    schemas: {
      ...querySchemas,
      ...graphSchemas,
      ...journalSchemas,
      topics: topicSchema,
      investigate: investigateSchema,
    },
    grants: {
      query: ["read", "sql"],
      describe: ["read", "sql"],
      state: ["read", "graph"],
      suggest: ["read", "graph"],
      checkPacket: ["read", "packets"],
      recordExposure: ["exposure", "packets"],
      beginImport: ["import", "hubImport"],
      importPage: ["import", "hubImport"],
      topics: ["read", "topicRanking"],
      investigate: ["read", "investigation"],
    },
    invoke(v, ctx, op, p, service) {
      if (Object.hasOwn(journalSchemas, op)) return intake(v, ctx, op, p);
      if (Object.hasOwn(graphSchemas, op)) return feedback(v, ctx, op, p, service);
      const graphEnabled = ctx.policy.features.includes("graph");
      if (op === "describe") {
        const visible = Object.fromEntries(
          Object.entries(columns).filter(([key]) => graphEnabled || key !== "claims"),
        );
        check(!p.relation || Object.hasOwn(visible, p.relation), "UNSUPPORTED");
        return {
          columns: p.relation ? { [p.relation]: visible[p.relation] } : visible,
          dialect: "restricted SELECT with positional bindings",
          maxRows: 50,
          maxEvents: 2000,
        };
      }
      if (op === "sources") return sources(project(v), p);
      if (op === "topics") return topics(v, ctx, project(v), p);
      if (op === "investigate") return investigate(v, p);
      const requestsClaims = /\bclaims\b/i.test(p.sql);
      check(!requestsClaims || graphEnabled, "UNSUPPORTED");
      const claims = requestsClaims ? graph(v, service.home).claims : [];
      return evaluate(p.sql, p.bindings, project(v, claims, p));
    },
  });
}
