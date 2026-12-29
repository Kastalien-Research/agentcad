import { z } from "zod";
import { canonical, check, id, int, sha, uid } from "./common.js";
import type { Context } from "./control.js";
import { actionViews, moduleStudy } from "./grounding.js";
import { investigate } from "./investigate.js";
import { catalog, query } from "./query.js";
import { card, filter, hits, terms, windowOf } from "./search.js";
import { graph, state } from "./state.js";
import type { Event } from "./vault.js";
import { Vault } from "./vault.js";

type View = {
  token: string;
  method: string;
  grant_id: string;
  fingerprint: string;
  cut: number;
  retention: number;
  policy: number;
  expiry: number;
  offset: number;
  keys_json: string;
};
const audience = z.enum(["private", "project"]);
const positive = z.number().int().min(1).max(50);
const safeCursor = z.string().uuid();

export function readable(c: Context, selected: unknown) {
  const name = audience.parse(selected);
  if (name === "project") {
    c.feature("team");
    c.require("team");
  } else c.require("read");
  return new Vault(c, name, true);
}

function lease(v: Vault, token: string, kind: string) {
  const row = v.one<View>(
    "SELECT * FROM v.views WHERE token=? AND grant_id=? AND method=?",
    safeCursor.parse(token),
    v.c.user.grant,
    kind,
  );
  check(
    row &&
      row.expiry > v.c.clock() &&
      row.retention === v.mark.retention &&
      row.policy === v.c.meta.generation,
    "STALE_VIEW",
  );
  return row;
}
function save(
  v: Vault,
  method: string,
  cut: number,
  expiry: number,
  fingerprint: string,
  offset: number,
  keys: string,
) {
  const token = uid();
  v.run(
    "INSERT INTO v.views VALUES(?,?,?,?,?,?,?,?,?,?)",
    token,
    v.c.user.grant,
    method,
    fingerprint,
    cut,
    v.mark.retention,
    v.c.meta.generation,
    expiry,
    offset,
    keys,
  );
  return token;
}
function ordinal(events: Event[]) {
  const counts = new Map<string, number>();
  return events.map((e) => {
    const index = (counts.get(e.sid) ?? 0) + 1;
    counts.set(e.sid, index);
    return index;
  });
}

function sessions(v: Vault, events: Event[]) {
  const groups = new Map<string, Event[]>();
  for (const e of events) {
    if (!groups.has(e.sid)) groups.set(e.sid, []);
    groups.get(e.sid)!.push(e);
  }
  return [...groups].map(([sid, list]) => {
    const first = list[0];
    const metadata = JSON.parse(first.payload);
    const started = list.find((e) => e.kind === "start")?.at ?? null;
    const closed = list.find((e) => e.kind === "close")?.at ?? null;
    const missing = list.some((e) => e.kind === "gap" || e.fidelity === "quota");
    const unanswered = list.filter(
      (e) =>
        e.kind === "proposal" &&
        !list.some(
          (other) =>
            other.action === e.action &&
            ["test_result", "verified_result", "denied", "error"].includes(other.kind),
        ),
    );
    const coverage = missing || unanswered.length || !started ? "partial" : closed ? "closed" : "open";
    return {
      session_ref: sid,
      actor_ref: first.actor,
      host: metadata.host,
      adapter: metadata.producer,
      child: metadata.child,
      task: first.task,
      run_ref: first.run,
      started,
      closed,
      coverage,
      unresolved: unanswered.map((e) => v.ref(e.eid)),
      unknownRoster: true,
    };
  });
}

function turns(v: Vault, events: Event[], content: boolean) {
  const ordinals = ordinal(events);
  const groups = new Map<string, number[]>();
  for (const [i, e] of events.entries()) {
    const key = e.sid + ":" + (e.turn ?? e.eid);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(i);
  }
  let budget = 65536;
  return [...groups.values()].map((group) => {
    const first = events[group[0]];
    const members = group.map((i) => events[i]);
    const items = members.map((e) => {
      if (content && e.digest && e.length !== null && e.length <= budget) {
        budget -= e.length;
        return v.read(v.ref(e.eid));
      }
      const data = JSON.parse(e.payload);
      return {
        ref: v.ref(e.eid),
        kind: e.kind,
        action: e.action,
        call: e.call,
        step: e.step,
        fidelity: e.fidelity,
        omitted: content,
        role: e.role,
        tool: data.tool,
        result: data.result,
        grounding: data.grounding,
        measurement: data.measurement,
        belief: data.belief,
        mapping: data.mapping,
      };
    });
    const incomplete = members.some(
      (e) =>
        e.kind === "gap" ||
        e.fidelity === "quota" ||
        (e.kind === "proposal" &&
          !members.some(
            (other) =>
              e.action === other.action &&
              ["test_result", "verified_result", "denied", "error"].includes(other.kind),
          )),
    );
    return {
      session_ref: first.sid,
      turn_ref: first.turn,
      first_ordinal: ordinals[group[0]],
      last_ordinal: ordinals[group[group.length - 1]],
      status: incomplete ? "partial" : "observed",
      items,
    };
  });
}
function relations(v: Vault, events: Event[]) {
  const ordinalOf = ordinal(events);
  const allowed = new Set(events.map((e) => e.eid));
  const group = sessions(v, events);
  const rows = events.map((e, i) => ({
    ref: v.ref(e.eid),
    session_ref: e.sid,
    turn_ref: e.turn,
    step_ref: e.step,
    action_ref: e.action,
    call_ref: e.call,
    ordinal: ordinalOf[i],
    observed_at: e.at,
    kind: e.kind,
    provenance: e.role,
    fidelity: e.fidelity,
    scope_ref: e.scope,
    run_ref: e.run,
    text: card(v, e).snippet ?? null,
  }));
  const links = events.flatMap((e) =>
    v
      .links(e.eid)
      .filter((l) => allowed.has(l.target))
      .map((l) => ({ source: v.ref(e.eid), relation: l.relation, target: v.ref(l.target) })),
  );
  const coverage = group.map((s) => ({
    session_ref: s.session_ref,
    kind: "observed",
    interval_ref: s.session_ref,
    state: s.coverage,
    reason: s.coverage === "partial" ? "incomplete" : "roster unknown",
  }));
  return {
    events: rows,
    sessions: group,
    turns: turns(v, events, false),
    links,
    coverage,
    ...actionViews(v, events),
    ...(v.c.enabled("state") ? { claims: graph(v, events) } : {}),
  };
}

function neighbors(v: Vault, e: Event, p: Record<string, unknown>, cut: number) {
  const relationsFilter = z.array(id).max(16).optional().parse(p.relations);
  const direction = z.enum(["in", "out", "both"]).default("both").parse(p.direction);
  const links = [
    ...(direction !== "in" ? v.links(e.eid).map((l) => ({ ...l, direction: "out" })) : []),
    ...(direction !== "out"
      ? v
          .all<{
            target: string;
            relation: string;
          }>("SELECT eid AS target,relation FROM v.links WHERE target=?", e.eid)
          .map((l) => ({ ...l, direction: "in" }))
      : []),
  ];
  return links
    .filter((l) => !relationsFilter || relationsFilter.includes(l.relation))
    .flatMap((l) => {
      const row = v.event(l.target);
      return row.seq <= cut ? [{ relation: l.relation, direction: l.direction, ...card(v, row) }] : [];
    });
}

export function readPage(c: Context, op: string, params: Record<string, unknown>) {
  const v = readable(c, params.audience ?? "private");
  const { cursor, ...p } = params;
  const limit = positive.parse(p.limit ?? (op === "query" ? 50 : 8));
  const fingerprint = sha(canonical(p));
  const old = cursor ? lease(v, safeCursor.parse(cursor), op) : undefined;
  if (old) check(old.fingerprint === fingerprint, "STALE_VIEW");
  const selection = p.selection ? lease(v, safeCursor.parse(p.selection), "selection") : undefined;
  const cut = old?.cut ?? selection?.cut ?? v.mark.head;
  const offset = old?.offset ?? 0;
  const selected: Set<string> | undefined = selection ? new Set(JSON.parse(selection.keys_json)) : undefined;
  const earliest = v.one<{ value: number | null }>(
    "SELECT MIN(expires) AS value FROM v.events WHERE seq<=?",
    cut,
  )?.value;
  const expiry = Math.min(
    earliest ?? Number.MAX_SAFE_INTEGER,
    c.user.expires,
    old?.expiry ?? c.clock() + 60000,
  );
  const filters = filter.parse(p);
  const get = () => windowOf(v, filters, cut).filter((e) => !selected || selected.has(e.eid));
  let rows: unknown[];
  let keys = "[]";
  let count: number | undefined;
  let selectionToken: string | undefined;
  switch (op) {
    case "read": {
      const ref = z.string().max(512).parse(p.ref);
      const lo = int.parse(p.lo ?? 0);
      const hi = int.optional().parse(p.hi);
      const encoding = z.enum(["text", "base64"]).optional().parse(p.encoding);
      check(hi === undefined || hi >= lo);
      check(hi === undefined || hi - lo <= 65536, "LIMIT");
      const event = v.resolve(ref);
      check(event.seq <= cut && (!selected || selected.has(event.eid)), "UNAVAILABLE");
      rows = [v.read(ref, lo, hi, encoding)];
      break;
    }
    case "sessions":
      rows = sessions(v, get());
      break;
    case "turns": {
      check(filters.session);
      const first = int.parse(p.from ?? 0),
        last = int.parse(p.to ?? Number.MAX_SAFE_INTEGER);
      rows = turns(v, get(), p.content === true).filter(
        (t) => t.last_ordinal >= first && t.first_ordinal <= last,
      );
      break;
    }
    case "coverage":
      rows = sessions(v, get()).map((row) => ({
        session: row.session_ref,
        status: row.coverage,
        unknownRoster: true,
        unresolved: row.unresolved,
        explanation: "Only admitted events from bound sources are observable.",
      }));
      break;
    case "neighbors": {
      const e = v.resolve(z.string().parse(p.ref));
      check(e.seq <= cut && !selected, "UNAVAILABLE");
      rows = neighbors(v, e, p, cut);
      break;
    }
    case "sources": {
      const views = actionViews(v, get());
      check(p.resource || p.module);
      rows = [...views.action_sources, ...views.module_links]
        .filter(
          (r) =>
            (!p.resource || r.resource_ref === p.resource) &&
            (!p.module || r.module_ref === p.module || r.module_ref?.split("@")[0] === p.module) &&
            (!p.relation || r.relation === p.relation) &&
            (!p.revision || r.revision_ref === p.revision),
        )
        .sort((a, b) => a.row_ref.localeCompare(b.row_ref));
      break;
    }
    case "modules": {
      c.feature("modules");
      const views = actionViews(v, get());
      check(!views.actions.some((a) => a.grounding_status === "unreported"), "INCOMPLETE");
      rows = moduleStudy(p.study, views.action_sources);
      break;
    }
    case "search": {
      const input = terms.parse(p.terms);
      const matches: { eid: string; score: number }[] = old
        ? JSON.parse(old.keys_json)
        : hits(v, filters, input, cut).filter((h) => !selected || selected.has(h.eid));
      check(matches.length <= 2000, "LIMIT");
      keys = JSON.stringify(matches);
      count = matches.length;
      rows = matches
        .slice(offset, offset + limit)
        .map((h) => ({ ...card(v, v.event(h.eid), input), score: h.score }));
      break;
    }
    case "investigate":
      rows = [investigate(v, get(), p)];
      break;
    case "query":
      c.feature("query");
      if (c.enabled("state") && cut !== v.mark.head) check(false, "STALE_VIEW");
      rows = query(relations(v, get()), p.sql, p.bindings);
      break;
    case "describe":
      rows = Object.entries(catalog)
        .filter(([name]) => name !== "claims" || c.enabled("state"))
        .map(([name, fields]) => ({
          name,
          columns: fields.split(" "),
          excerptBytes: 256,
          ordinal: "within exposed window",
          time: "Unix milliseconds",
        }));
      break;
    case "select": {
      const list = get();
      selectionToken = save(v, "selection", cut, expiry, fingerprint, 0, canonical(list.map((e) => e.eid)));
      rows = list.map((e) => ({ ref: v.ref(e.eid), kind: e.kind }));
      break;
    }
    case "state":
    case "suggest":
      check(!selected && cut === v.mark.head, "STALE_VIEW");
      rows = state(v, op, p);
      break;
    default:
      check(false, "UNSUPPORTED");
  }
  const items = count === undefined ? rows.slice(offset, offset + limit) : rows;
  check(Buffer.byteLength(JSON.stringify(items)) <= 512 * 1024, "LIMIT");
  const more = offset + limit < (count ?? rows.length);
  const next = more ? save(v, op, cut, expiry, fingerprint, offset + limit, keys) : undefined;
  const view = v.mask([cut, v.mark.retention, c.meta.generation, c.user.grant, op, fingerprint]);
  check(c.clock() < expiry, "STALE_VIEW");
  return {
    items,
    view,
    asOf: v.mask([cut, v.mark.retention, c.user.grant]),
    coverage: "admitted_only",
    warnings: ["Roster completeness unknown"],
    next,
    truncated: more,
    selection: selectionToken,
  };
}
