import type { Owner, Session } from "./authority.js";
import { append, available } from "./intake.js";
import { type Data, hash, id, integer, list, object, requireThat } from "./kernel.js";
import { usingVault } from "./vault.js";

export type Hub = (method: string, args: Data) => Promise<Data>;

// Owner supplies a separate trusted mapping. Neither an agent's self-report
// nor a project marker authenticates a Hub account.
export function bindHub(a: Owner, config: Data) {
  const p = object(config, "workspace teamRun actors");
  a.require("contacts");
  return a.db.transaction(() => {
    for (const [actor, agent] of Object.entries(object(p.actors))) {
      a.db.run("INSERT INTO hub_routes VALUES(?,?,?,?)", id(actor), id(agent), id(p.workspace), id(p.teamRun));
    }
  });
}
function route(a: Owner, actor: string) {
  const r = a.db.one("SELECT * FROM hub_routes WHERE actor=?", actor);
  requireThat(r, "NO_ROUTE");
  if (actor !== "workspace") {
    requireThat(a.db.one(`SELECT 1 FROM grants WHERE actor=? AND revoked=0 AND role='agent' AND expires>?
      AND instr(','||rights||',', ',contacts,')>0`, actor, a.now()), "NO_ROUTE");
  }
  return { workspaceId: r.workspace, agentId: r.agent, teamRunId: r.team_run };
}

async function relayPost(a: Owner, hub: Hub, post: Data) {
  const origin = route(a, post.author);
  const target = route(a, post.target);
  const assignment = () => a.db.one("SELECT * FROM assignments WHERE problem=? AND lease>? AND active=1", post.problem, a.now());
  const owner = assignment();
  requireThat(owner && owner.generation === post.generation && !post.retired && origin.workspaceId === target.workspaceId, "NO_ROUTE");
  const agent = route(a, owner.owner);
  const from = { workspaceId: origin.workspaceId, agentId: origin.agentId };
  const to = { workspaceId: target.workspaceId, agentId: target.agentId };
  const matched = (await hub("listProblems", from)).problems.find((p: Data) => p.id === post.problem);
  requireThat(matched?.assignedTo === agent.agentId && !["resolved", "closed"].includes(matched.status), "NO_ROUTE");
  const command = { id: "uc-memory-" + post.id, teamRunId: origin.teamRunId };
  const expected = "msg:" + command.id;
  const content = `[${post.role} · ${post.exchange_id} · ${post.request}] ${post.content}`;
  const read = async (binding: Data) => {
    const channel = await hub("readChannel", { ...binding, problemId: post.problem });
    return channel.messages.find((m: Data) => m.id === expected && m.agentId === origin.agentId && m.content === content);
  };
  if (!(await read(from))) {
    a.require("contacts");
    route(a, post.author);
    route(a, post.target);
    requireThat(assignment()?.generation === post.generation, "FENCED");
    const result = await hub("postMessage", { ...from, problemId: post.problem, content, command });
    requireThat(result.message?.id === expected && result.problemId === post.problem, "INCOMPLETE");
  }
  a.db.run("UPDATE posts SET hub=? WHERE id=?", expected, post.id);
  requireThat(await read(to), "INCOMPLETE");
  requireThat(assignment()?.generation === post.generation, "FENCED");
  a.db.run("UPDATE posts SET readback=? WHERE id=?", expected, post.id);
  return expected;
}

// A failed effect is deliberately still pending. A subsequent run first reads
// the channel and reuses the command identity if there was an ambiguous reply.
export async function relay(a: Owner, hub: Hub) {
  a.require("contacts");
  const pending: string[] = [];
  const sent: string[] = [];
  const sources = a.db.all(`SELECT h.* FROM sources h LEFT JOIN hub_changes c ON h.id=c.change_id
    WHERE c.remote IS NULL ORDER BY h.seq LIMIT 64`);
  for (const source of sources) {
    try {
      const { workspaceId, agentId, teamRunId } = route(a, source.producer);
      const command = { id: "uc-change-" + hash(JSON.stringify([a.control().uid, source.id])), teamRunId };
      const result = await hub("recordWorkChange", { workspaceId, agentId, command, kind: "contract_changed",
        summary: source.summary, scopes: [], contractRefs: [source.source], severity: "advisory" });
      requireThat(result.change?.changeId === "chg:" + command.id, "INCOMPLETE");
      const impacts = (await hub("listImpacts", { workspaceId, agentId })).impacts.filter((i: Data) => i.changeId === result.change.changeId);
      a.db.transaction(() => {
        for (const impact of impacts) {
          const work = a.db.one("SELECT * FROM assignments WHERE problem=?", impact.targetProblemId);
          if (work && route(a, work.owner).agentId === impact.targetAgentId) {
            a.db.run("UPDATE exchanges SET impact=? WHERE problem=? AND change_id=?", impact.impactId, work.problem, source.id);
          }
        }
        a.db.run("INSERT OR IGNORE INTO hub_changes VALUES(?,?,?)", source.id, result.change.changeId,
          JSON.stringify(impacts.map((i: Data) => i.impactId)));
      });
    } catch { pending.push(source.id); }
  }
  for (const post of a.db.all(`SELECT p.*,r.generation,r.retired FROM posts p JOIN requests r ON r.id=p.request
    WHERE p.readback IS NULL AND r.retired=0 ORDER BY p.seq LIMIT 128`)) {
    try { sent.push(await relayPost(a, hub, post)); }
    catch { pending.push(post.id); }
  }
  return { sent, pending, confirmation: "Hub channel readback only" };
}

// This lease is independent of pings, XREF review, and the existing impact
// watcher. Explicit epoch and population approval are operator inputs.
export function beginImport(s: Session, p: Data) {
  object(p, "workspace epoch after lease");
  s.authority.require("import");
  s.check("import");
  requireThat(s.principal.task === p.workspace && s.principal.host === "hub", "UNAUTHENTICATED");
  return usingVault(s.authority, s.principal.audience, v => {
    available(s, v, "import");
    requireThat(v.meta.owner === s.actor, "UNAUTHENTICATED");
    const workspace = id(p.workspace);
    const row = v.db.one("SELECT * FROM v.imports WHERE workspace=?", workspace);
    const after = integer(p.after);
    const expires = integer(p.lease, s.now + 1, s.principal.expires);
    if (row) {
      requireThat(row.epoch === p.epoch && row.cursor === after && row.expires <= s.now, "FENCED");
      v.db.run("UPDATE v.imports SET fence=fence+1,expires=? WHERE workspace=?", expires, workspace);
    } else {
      v.db.run("INSERT INTO v.imports VALUES(?,?,1,?,?,NULL,?)", workspace, id(p.epoch), after, after, expires);
    }
    return { workspace, epoch: p.epoch, fence: (row?.fence ?? 0) + 1 };
  });
}

export async function importPage(s: Session, lease: Data, hub: Hub) {
  const a = s.authority;
  const read = () => {
    s.check("import");
    a.require("import");
    const row = s.db.one("SELECT * FROM v.imports WHERE workspace=?", id(lease.workspace));
    requireThat(row && row.epoch === lease.epoch && row.fence === lease.fence && row.expires > s.now, "FENCED");
    return row;
  };
  const after = usingVault(a, s.principal.audience, () => read().cursor);
  // Bind the importing grant to its approved workspace and durable Hub agent.
  requireThat(s.principal.task === lease.workspace && s.principal.host === "hub", "UNAUTHENTICATED");
  const page = await hub("readWorkspaceEvents", { workspaceId: lease.workspace, agentId: s.actor, after, limit: 16 });
  requireThat(page.coordination?.backend === "celld" && !page.truncated && page.count === page.events.length, "INCOMPLETE");
  return usingVault(a, s.principal.audience, v => {
    available(s, v, "import");
    const state = read();
    requireThat(state.cursor === after && v.meta.owner === s.actor, "RESYNC");
    let cursor = after;
    for (const event of list<Data>(page.events, e => object(e), 16)) {
      requireThat(event.sequence === cursor + 1 && typeof event.eventId === "string", "RESYNC");
      const nonce = hash(JSON.stringify([lease.workspace, lease.epoch, event.sequence, event.eventId]));
      append(v, undefined, s, { nonce, kind: event.type === "message_posted" ? "hub_post" : "hub_change",
        fields: { type: id(event.type) } });
      cursor++;
    }
    read();
    v.db.run("UPDATE v.imports SET cursor=? WHERE workspace=?", cursor, lease.workspace);
    return { cursor, upperBound: "open" };
  });
}
