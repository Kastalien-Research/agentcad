import type { Session } from "./authority.js";
import { invoke, operations, protocol } from "./broker.js";
import { available } from "./intake.js";
import { type Data, errorCode, id, object, random, requireThat } from "./kernel.js";
import { readOnlyRegistry } from "./registry.js";
import { usingVault } from "./vault.js";

const reads = [
  "capabilities", "sessions", "search", "turns", "read", "describe", "neighbors", "query", "select", "state",
  "suggest", "sources", "coverage", "topics", "inbox", "channel", "references", ...readOnlyRegistry,
];
const hints: Record<string, string> = {
  sessions: "List admitted sessions, including unassigned work. Filter by actor, host, task or run.",
  search: "Literal FTS5 terms[] with optional kinds[], sid, run, limit and cursor. Follow exact refs with read.",
  turns: "Open a session using sid and optional includeText and ordinal bounds lo, hi.",
  query: "Bounded SELECT over describe tables with sql and bindings[].",
  read: "Exact ref bytes in [lo,hi), encoding base64 or text. Request small pages in Code Mode.",
  sources: "Look up direct citations by module or resource and optional revision.",
  report: "Report an observation with text or a claim with fields, falsifier and optional links[].",
  state: "Choose name claims, unresolved, constraints, entities or changes.",
  suggest: "Optional evidence and tool lists. Supply terms[], version and optional arm control, one or full.",
  ack: "Acknowledge a directed exchange and request. This does not resolve an impact.",
  reply: "Reply with exchange, request, body and optional new question.",
  inbox: "Read assigned directed requests and their acknowledgment states.",
  channel: "Read posts, requests and pings by exchange. Pass result.next as cursor with the same exchange until absent. Optional limit 1–50.",
};

export function connectMemory(s: Session, wikiPresent = true) {
  requireThat(["reader", "agent"].includes(s.principal.role) && s.principal.destination === "model", "UNAUTHENTICATED");
  if (s.principal.audience) usingVault(s.authority, s.principal.audience, v => {
    requireThat(v.config.model, "UNAUTHENTICATED");
    if (!v.meta.owner) s.authority.require("team");
  });
  const list = operations(s);
  const catalog = Object.fromEntries(list.map(op => [op, {
    title: op, category: "memory", description: (hints[op] ?? "Project operation " + op + ".")
      + (reads.includes(op) ? "" : " Supply a fresh requestId and reuse it only for an identical retry."),
    sdkMethod: "tb.memory." + op, readOnly: reads.includes(op),
  }]));
  return {
    catalog,
    requireHandle(value: unknown) {
      try {
        requireThat(typeof value === "string", "INVALID");
        usingVault(s.authority, s.principal.audience, v => {
          available(s, v, "read");
          if (value.startsWith("ucmem://")) v.event(value);
          else requireThat(v.db.one(`SELECT 1 FROM v.cuts WHERE token=? AND principal=?
            AND cut=? AND epoch=? AND until>?`, id(value), s.principal.digest, v.meta.cut, s.authority.control().epoch, s.now), "UNAVAILABLE");
        });
      } catch (e) { throw new Error(errorCode(e)); }
    },
    call(op: string, params: Data) {
      try {
        requireThat(Object.hasOwn(catalog, op), "UNSUPPORTED");
        const { requestId, ...input } = object(params);
        const request = { schema: protocol, op, requestId: requestId ? id(requestId) : reads.includes(op) ? random() : id(requestId), params: input };
        return invoke(s, request, wikiPresent);
      } catch (e) { throw new Error(errorCode(e)); }
    },
  };
}
