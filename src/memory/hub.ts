// Use the existing public Hub operation surface only. Never call a cell
// journal transport directly or infer channel receipt from an impact.
import { z } from "zod";
import { canonical, check, id, int, label, sha } from "./common.js";
import { atomic } from "./control.js";
import type { Context, Login } from "./control.js";
import { openExchange, requireCurrent } from "./coordination.js";
import type { Work } from "./coordination.js";
import { capture } from "./intake.js";
import { Vault } from "./vault.js";

export type Hub = (method: string, args: Record<string, unknown>) => Promise<unknown>;
type Queue = { id: string; op: string; actor: string; args: string; local_id: string; workspace: string };
type Scope = { workspaceId: string; agentId: string };
const message = z.object({ id: z.string(), agentId: id, content: z.string() });
const impact = z.object({
  impactId: z.string(),
  targetProblemId: id,
  targetAgentId: id,
  targetIntentGeneration: int,
  changeId: z.string(),
  status: z.string(),
});
const journalRow = z.object({
  sequence: int.positive(),
  eventId: z.string(),
  type: id,
  data: z.record(z.unknown()),
});
const page = z.object({ events: z.array(journalRow).max(100) });
const authorized = (c: Context): Scope => {
  check(c.user.workspace && c.user.hubAgent, "UNAUTHENTICATED");
  return { workspaceId: c.user.workspace, agentId: c.user.hubAgent };
};

export async function connect(login: Login): Promise<Hub> {
  const url = atomic(login, (c) => {
    authorized(c);
    check(c.user.hubUrl, "UNAVAILABLE");
    return c.user.hubUrl;
  });
  const entry = new URL("../../plugins/unicomplex-impact/hub.mjs", import.meta.url).href;
  return (await import(entry)).connectHub(url).hub;
}

function assigned(c: Context, w: Work, workspace: string) {
  const rows = c.all<{ agent: string }>(
    `SELECT DISTINCT json_extract(profile,'$.hubAgent') AS agent FROM permits
    WHERE active=1 AND json_extract(profile,'$.principal')=? AND json_extract(profile,'$.workspace')=?
      AND json_extract(profile,'$.expires')>?`,
    w.owner,
    workspace,
    c.clock(),
  );
  check(rows.length === 1, "FENCED");
  return rows[0].agent;
}
function pending(c: Context) {
  c.feature("coordinate");
  c.require("coordinate", "producer");
  const scope = authorized(c);
  const entries = c.all<Queue>(
    "SELECT * FROM hub_queue WHERE actor=? AND workspace=? AND result IS NULL ORDER BY rowid LIMIT 50",
    c.user.principal,
    scope.workspaceId,
  );
  return { scope, entries };
}
async function post(login: Login, hub: Hub, entry: Queue, scope: Scope) {
  const args = JSON.parse(entry.args);
  const expectedId = "msg:" + entry.id;
  const get = async () => {
    const channel = z
      .object({ problemId: id, messages: z.array(message) })
      .parse(await hub("readChannel", { ...scope, problemId: args.problemId }));
    check(channel.problemId === args.problemId, "INCOMPLETE");
    const saved = channel.messages.find((m) => m.id === expectedId);
    if (saved) check(saved.agentId === scope.agentId && saved.content === args.content, "FENCED");
    return saved;
  };
  const owner = atomic(login, (c) => {
    const m = c.need<{ work: string; generation: number }>(
      "SELECT * FROM messages WHERE id=?",
      entry.local_id,
    );
    const w = requireCurrent(c, m.work, m.generation);
    check(w.channel === args.problemId, "FENCED");
    return assigned(c, w, scope.workspaceId);
  });
  const list = z
    .object({ problems: z.array(z.object({ id, assignedTo: id.nullish() })) })
    .parse(await hub("listProblems", scope));
  check(
    list.problems.some((p) => p.id === args.problemId && p.assignedTo === owner),
    "FENCED",
  );
  let found = await get();
  if (!found) {
    atomic(login, (c) => {
      check(
        pending(c).entries.some((e) => e.id === entry.id),
        "FENCED",
      );
      const m = c.need<{ work: string; generation: number }>(
        "SELECT * FROM messages WHERE id=?",
        entry.local_id,
      );
      const active = requireCurrent(c, m.work, m.generation);
      check(active.channel === args.problemId && assigned(c, active, scope.workspaceId) === owner, "FENCED");
    });
    const sent = z.object({ message }).parse(await hub("postMessage", { ...scope, ...args }));
    check(sent.message.id === expectedId, "FENCED");
    found = await get();
  }
  check(found, "INCOMPLETE");
  atomic(login, (c) => {
    const m = c.need<{ work: string; generation: number }>(
      "SELECT * FROM messages WHERE id=?",
      entry.local_id,
    );
    requireCurrent(c, m.work, m.generation);
    c.run("UPDATE messages SET hub_id=? WHERE id=?", expectedId, entry.local_id);
    c.run("UPDATE hub_queue SET result=? WHERE id=?", canonical({ message: expectedId }), entry.id);
  });
}

async function report(login: Login, hub: Hub, entry: Queue, scope: Scope) {
  const args = JSON.parse(entry.args);
  const input = { ...scope, ...args };
  atomic(login, (c) =>
    check(
      pending(c).entries.some((e) => e.id === entry.id),
      "FENCED",
    ),
  );
  const result = z
    .object({ change: z.object({ changeId: z.string(), agentId: id }), impactIds: z.array(z.string()) })
    .parse(await hub("recordWorkChange", input));
  check(result.change.agentId === scope.agentId && result.change.changeId === "chg:" + entry.id, "FENCED");
  const seen = z.object({ impacts: z.array(impact) }).parse(await hub("listImpacts", scope));
  const verified = seen.impacts.filter(
    (i) => result.impactIds.includes(i.impactId) && i.changeId === result.change.changeId,
  );
  check(verified.length === result.impactIds.length, "INCOMPLETE");
  atomic(login, (c) => {
    for (const i of verified) {
      const work = c.one<Work>("SELECT * FROM works WHERE channel=? AND active=1", i.targetProblemId);
      if (!work || !work.owner || assigned(c, work, scope.workspaceId) !== i.targetAgentId) continue;
      c.run(
        "INSERT INTO impact_links VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        i.impactId,
        entry.local_id,
        work.work,
        canonical(i),
      );
      openExchange(
        c,
        work,
        entry.local_id,
        c.user.principal,
        ["possible live impact " + i.changeId],
        c.clock(),
      );
    }
    c.run("UPDATE hub_queue SET result=? WHERE id=?", canonical(result), entry.id);
  });
}

export async function flushHub(login: Login, hub: Hub) {
  const { scope, entries } = atomic(login, pending);
  const results = [];
  for (const entry of entries) {
    try {
      if (entry.op === "postMessage") await post(login, hub, entry, scope);
      else if (entry.op === "recordWorkChange") await report(login, hub, entry, scope);
      else check(false, "UNSUPPORTED");
      results.push({ id: entry.id, stored: true });
    } catch {
      results.push({ id: entry.id, stored: false, pending: true });
    }
  }
  return results;
}

export async function inspectImpact(login: Login, hub: Hub, key: string) {
  const scope = atomic(login, (c) => {
    c.feature("coordinate");
    c.require("coordinate");
    return authorized(c);
  });
  const list = z
    .object({ impacts: z.array(impact) })
    .parse(await hub("listImpacts", { ...scope, targetAgentId: scope.agentId }));
  const target = list.impacts.find((i) => i.impactId === key && i.targetAgentId === scope.agentId);
  check(target, "UNAVAILABLE");
  let after = 0;
  for (let batch = 0; batch < 200; batch++) {
    const rows = page.parse(await hub("readWorkspaceEvents", { ...scope, after, limit: 20 })).events;
    if (!rows.length) break;
    for (const e of rows) {
      check(e.sequence === after + 1, "INCOMPLETE");
      after = e.sequence;
      if (e.type !== "work_change_recorded") continue;
      const change = z.object({ changeId: z.string(), summary: z.string() }).parse(e.data.change);
      if (change.changeId === target.changeId) {
        atomic(login, (c) => check(authorized(c).agentId === scope.agentId, "FENCED"));
        return { target, change, sequence: after };
      }
    }
  }
  return check(false, "INCOMPLETE");
}

// Explicit only. A 'seen' response never calls this function.
export async function disposition(login: Login, hub: Hub, params: unknown) {
  const p = z
    .object({
      impactId: z.string(),
      disposition: z.enum(["accepted", "not_applicable"]),
      note: label,
      requestId: id,
    })
    .strict()
    .parse(params);
  const evidence = await inspectImpact(login, hub, p.impactId);
  check(evidence && evidence.target.status === "pending", "FENCED");
  const scope = atomic(login, authorized);
  const result = await hub("acknowledgeImpact", {
    ...scope,
    impactId: p.impactId,
    disposition: p.disposition,
    note: p.note,
    command: { id: p.requestId },
  });
  const current = await inspectImpact(login, hub, p.impactId);
  check(current && current.target.status === "acknowledged", "INCOMPLETE");
  return result;
}

function source(c: Context) {
  c.feature("capture");
  c.feature("import");
  c.require("importer");
  const scope = authorized(c);
  const permission = c.user.journal;
  check(permission, "UNAUTHENTICATED");
  const vault = new Vault(c, "private", true);
  const issuer = vault.mask([scope.workspaceId, permission.issuer]);
  return { scope, vault, issuer, permission };
}

export async function importPage(login: Login, hub: Hub) {
  const lease = atomic(login, (c) => {
    const { vault, issuer, permission, scope } = source(c);
    const row = vault.one<{ position: number; holder: string; fence: number; lease: number }>(
      "SELECT * FROM v.journals WHERE issuer=?",
      issuer,
    );
    check(!row || row.holder === c.user.grant || row.lease <= c.clock(), "BUSY");
    const fence = (row?.fence ?? 0) + 1;
    const after = row?.position ?? permission.startAfter;
    vault.run(
      "INSERT INTO v.journals VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET fence=excluded.fence,lease=excluded.lease,holder=excluded.holder",
      issuer,
      after,
      fence,
      c.clock() + 30000,
      c.user.grant,
    );
    return { after, fence, scope };
  });
  const data = page.parse(
    await hub("readWorkspaceEvents", { ...lease.scope, after: lease.after, limit: 20 }),
  );
  return atomic(login, (c) => {
    const { issuer, vault, permission } = source(c);
    const current = vault.one(
      "SELECT 1 FROM v.journals WHERE issuer=? AND position=? AND fence=? AND holder=? AND lease>?",
      issuer,
      lease.after,
      lease.fence,
      c.user.grant,
      c.clock(),
    );
    check(current, "FENCED");
    let position = lease.after;
    for (const e of data.events) {
      const stamp = vault.mask([e.eventId, e.type, e.data]);
      if (e.sequence <= position) {
        const stored = vault.one<{ stamp: string }>(
          "SELECT stamp FROM v.imported WHERE issuer=? AND pos=?",
          issuer,
          e.sequence,
        );
        check(stored?.stamp === stamp, "RESYNC");
        continue;
      }
      check(e.sequence === position + 1, "RESYNC");
      // Enrollment permits event-type observations, never raw message bodies,
      // Hub identifiers, arbitrary content, or a shared journal ordinal.
      if (permission.types.includes(e.type)) {
        const key = sha(canonical([issuer, e.sequence]));
        capture(c, { kind: "journal", nativeKey: key, tool: id.parse(e.type) }, key);
      }
      vault.run("INSERT INTO v.imported VALUES(?,?,?)", issuer, e.sequence, stamp);
      position = e.sequence;
    }
    vault.run("UPDATE v.journals SET position=?,lease=0 WHERE issuer=?", position, issuer);
    return { position, upperBound: "open", fidelity: "event kind only" };
  });
}
