// Pull from the public, membership-checked route. Nothing in the adapter can
// access a celld transport, another client's impact cursor, or a private wiki.
import { pathToFileURL } from "node:url";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";
import { append } from "./admission.mjs";
import { keyed } from "./vault.mjs";
import { check, hash, id, integer, schema, z, requireAccess } from "./primitives.mjs";

const event = schema({ sequence: integer.positive(), type: id, event: id });
export const journalSchemas = {
  beginImport: schema({ startAfter: integer, fence: integer, head: integer.nullable() }),
  importPage: schema({
    after: integer,
    fence: integer.positive(),
    events: z.array(event).max(100),
    head: integer.nullable(),
  }),
};

export function intake(v, ctx, op, p) {
  requireAccess(ctx, "import", "hubImport");
  requireAccess(ctx, "capture", "capture");
  check(
    ctx.workspace &&
      ctx.issuer &&
      ctx.hubId &&
      ctx.hubURL &&
      ctx.host === "hub" &&
      ctx.audience === "private" &&
      ctx.classes.includes("hub_event"),
    "UNAUTHENTICATED",
  );
  const name = keyed(ctx, "hub", ctx.issuer, ctx.workspace);
  const prior = v.get("SELECT * FROM @.cursors WHERE name=?", name);
  if (op === "beginImport") {
    check((prior?.fence ?? 0) === p.fence, "FENCED");
    check(prior || ctx.startAfter === p.startAfter, "FENCED");
    check(!prior || prior.epoch === ctx.epoch, "FENCED");
    check(!prior || prior.position === p.startAfter, "RESYNC");
    if (!prior && p.head !== null && p.startAfter < p.head) requireAccess(ctx, "import", "backfill");
    check(p.head === null || p.head >= (prior?.head ?? p.startAfter), "INCOMPLETE");
    v.run(
      "INSERT INTO @.cursors VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET" +
        " fence=excluded.fence,owner=excluded.owner,head=excluded.head",
      name,
      p.startAfter,
      p.fence + 1,
      ctx.epoch,
      p.head,
      ctx.lease,
    );
    v.changed();
    return {
      fence: p.fence + 1,
      after: p.startAfter,
      workspaceId: ctx.workspace,
      agentId: ctx.hubId,
      url: ctx.hubURL,
    };
  }
  check(prior && prior.fence === p.fence && prior.owner === ctx.lease && prior.epoch === ctx.epoch, "FENCED");
  check(p.head === null || p.head >= (prior.head ?? prior.position), "INCOMPLETE");
  check(p.after <= prior.position, "RESYNC");
  let position = p.after;
  const head = p.head ?? prior.head;
  for (const entry of p.events) {
    check(++position === entry.sequence && (head === null || position <= head), "INCOMPLETE");
    const source = keyed(ctx, "journal", name, ctx.epoch, position);
    const native = keyed(ctx, "event", name, ctx.epoch, entry.event);
    const value = {
      p: {},
      kind: "hub_event",
      native,
      fields: { type: entry.type, event: native },
      proof: "journal",
      edges: [],
      fidelity: "metadata",
      media: null,
      bytes: null,
    };
    append(v, ctx, value, native, source);
  }
  check(p.events.length || head === null || head <= prior.position, "INCOMPLETE");
  if (position > prior.position || head !== prior.head) {
    v.run(
      "UPDATE @.cursors SET position=?,head=? WHERE name=? AND fence=?",
      Math.max(position, prior.position),
      head,
      name,
      p.fence,
    );
    v.changed();
  }
  return { after: Math.max(position, prior.position), fence: p.fence, head, coverage: "metadata only" };
}

export async function importOne(hub, binding, after, limit = 100) {
  const value = await hub("readWorkspaceEvents", {
    agentId: binding.agentId,
    workspaceId: binding.workspaceId,
    after,
    limit,
  });
  const page = typeof value === "string" ? JSON.parse(value) : value;
  check(!page.truncated && Array.isArray(page.events), "INCOMPLETE");
  return page.events.map((row) => ({ sequence: row.sequence, type: row.type, event: hash(row.eventId) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, after, fence, head] = process.argv;
  const start = await call(file, "beginImport", {
    startAfter: Number(after),
    fence: Number(fence),
    head: head ? Number(head) : null,
  });
  const { hub } = connectHub(start.url);
  const events = await importOne(hub, start, start.after);
  const result = await call(file, "importPage", {
    after: start.after,
    fence: start.fence,
    events,
    head: head ? Number(head) : null,
  });
  console.log(JSON.stringify({ after: result.after, fence: result.fence }));
}
