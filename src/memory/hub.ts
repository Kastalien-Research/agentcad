import { z } from "zod";
import {
  check, execute, id, integer, keyed, requirePermission, row, transact,
  uid, type Data, type Profile, type Session,
} from "./core.js";
import { scope } from "./event.js";
import { readRegistry, saveRegistry } from "./registry.js";
import { Vaults } from "./vault.js";

// Deliberately narrow port. Only an owner-controlled route may select a
// workspace/identity. Never call a cell transport behind the Hub's checks.
export type Hub = (method: string, args: Data) => Promise<unknown>;

export async function localHub(url: string): Promise<Hub> {
  check(/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp\/modern$/.test(url));
  const path = "../../plugins/unicomplex-impact/hub.mjs";
  const { connectHub } = await import(path);
  return connectHub(url).hub;
}

const channel = z.object({
  problemId: id, messages: z.array(z.object({ id, agentId: id, content: z.string() })),
});
const impacts = z.object({ impacts: z.array(z.object({
  impactId: z.string().max(512), changeId: id, targetAgentId: id, targetProblemId: id,
})) });

async function readChangeImpacts(call: Hub, changeId: string) {
  const page = impacts.extend({ next: z.object({ after: z.string() }).optional() });
  const matches: z.infer<typeof impacts>["impacts"] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const result = page.parse(await call("listImpacts", { changeId, headersOnly: true, ...(after ? { after } : {}) }));
    matches.push(...result.impacts);
    if (!result.next) return matches;
    after = result.next.after;
    check(result.impacts.at(-1)?.impactId === after && !seen.has(after), "RESYNC");
    seen.add(after);
  }
}

export async function reconcile(profile: Profile, cwd: string, hub: Hub) {
  const auth = <T>(fn: (s: Session) => T) => transact(profile, cwd, s => {
    requirePermission(s, "route");
    check(s.project.workspace && s.binding.destination === "service", "UNAUTHENTICATED");
    return fn(s);
  });
  const { agentId, workspaceId, actor, pending, changes } = auth(s => {
    const r = readRegistry(s);
    const actor = s.project.messenger === s.binding.actor ? "workspace" : s.binding.actor;
    return { agentId: s.binding.actor, workspaceId: s.project.workspace, actor,
      pending: r.messages.filter(m => m.author === actor && !m.retired && ["queued", "failed"].includes(m.route)),
      changes: r.changes.filter(c => c.author === actor && !c.routed && !c.proposal) };
  });
  const call = async (name: string, args: Data) => {
    auth(() => true);
    return hub(name, { ...args, workspaceId, agentId });
  };
  const sent: string[] = [];
  const failed: string[] = [];
  for (const change of changes.slice(0, 32)) {
    try {
      const response = await call("recordWorkChange", { command: { id: "ucx-" + change.id },
        contractRefs: [change.family], assumptionIds: change.assumptions, scopes: change.scopes ?? [],
        kind: change.kind, severity: "advisory", summary: change.summary });
      const hubId = z.object({ change: z.object({ changeId: id }) }).parse(response).change.changeId;
      const list = await readChangeImpacts(call, hubId);
      auth(s => {
        const r = readRegistry(s);
        const c = r.changes.find(item => item.id === change.id)!;
        c.hubId = hubId;
        c.routed = true;
        for (const review of r.reviews.filter(x => x.change === change.id)) {
          const w = r.works.find(x => x.work === review.work)!;
          const impact = list.find(x => x.changeId === hubId && x.targetAgentId === w.owner &&
            x.targetProblemId === w.channel);
          review.hubChange = hubId;
          review.impactId = impact?.impactId;
        }
        saveRegistry(s, r);
      });
    } catch { failed.push(change.id); }
  }
  for (const m of pending.slice(0, 64)) {
    const current = () => auth(s => {
      const registry = readRegistry(s);
      const item = registry.messages.find(x => x.id === m.id);
      const review = registry.reviews.find(x => x.id === m.review);
      const work = registry.works.find(x => x.work === review?.work);
      check(item && !item.retired && work?.generation === m.generation && work.channel === m.channel, "FENCED");
      return { review, work };
    });
    try {
      const { work, review } = current();
      const problemId = work.channel;
      const command = { id: "ucm-" + m.id };
      const expected = "msg:" + command.id;
      const content = JSON.stringify({ schema: "uc.review/1", exchange: m.review, change: review!.change,
        request: m.request, id: m.id, replyTo: m.replyTo, recipient: m.recipient,
        generation: m.generation, author: actor, body: m.body });
      const find = async () => {
        const result = channel.parse(await call("readChannel", { problemId, messageId: expected }));
        check(result.problemId === problemId, "UNAVAILABLE");
        return result.messages.find(x => x.id === expected && x.agentId === agentId && x.content === content);
      };
      if (!await find()) {
        current();
        await call("postMessage", { problemId, content, command });
      }
      const confirmed = await find();
      check(confirmed, "UNAVAILABLE");
      auth(s => {
        const r = readRegistry(s);
        const item = r.messages.find(x => x.id === m.id)!;
        check(!item.retired, "FENCED");
        item.route = "stored";
        item.hubId = confirmed.id;
        saveRegistry(s, r);
      });
      sent.push(confirmed.id);
    } catch {
      failed.push(m.id);
      auth(s => {
        const r = readRegistry(s);
        const item = r.messages.find(x => x.id === m.id);
        if (item && item.route !== "stored") item.route = "failed";
        saveRegistry(s, r);
      });
    }
  }
  return { stored: sent, retry: failed };
}

const event = z.object({ sequence: integer, eventId: id, type: id });
const journal = z.object({ events: z.array(event).max(100) });

export function claimImporter(profile: Profile, cwd: string, epoch: string, after: number) {
  return transact(profile, cwd, s => {
    requirePermission(s, "import", "capture");
    check(s.binding.host === "hub" && s.project.workspace);
    const source = keyed(s.project.key, [s.project.workspace, id.parse(epoch), s.binding.actor]);
    const lease = uid();
    const old = row<{ cursor: number }>(s.db, "SELECT cursor FROM importer WHERE source=?", source);
    check(!old || old.cursor === integer.parse(after), "RESYNC");
    execute(s.db, "INSERT INTO importer VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET lease=excluded.lease",
      source, integer.parse(after), lease);
    return { source, lease, after };
  });
}

export async function importPage(profile: Profile, cwd: string, hub: Hub,
  cursor: ReturnType<typeof claimImporter>) {
  const validate = (s: Session) => {
    requirePermission(s, "capture", "import");
    check(s.project.workspace && s.binding.host === "hub" && s.binding.classes.includes("hub"), "UNSUPPORTED");
    check(row(s.db, "SELECT 1 FROM importer WHERE source=? AND lease=? AND cursor=?", cursor.source, cursor.lease,
      cursor.after), "FENCED");
    return { workspaceId: s.project.workspace, agentId: s.binding.actor };
  };
  const route = transact(profile, cwd, validate);
  const result = await hub("readWorkspaceEvents", { ...route, after: cursor.after, limit: 100, headersOnly: true });
  const { events } = journal.parse(result);
  return transact(profile, cwd, s => {
    validate(s);
    const stores = new Vaults(s);
    let after = cursor.after;
    for (const e of events) {
      check(e.sequence === after + 1, "RESYNC");
      // The grant admits event type metadata. No channel text, payloads,
      // problem details, or upstream identifiers enter the search index.
      const identity = keyed(s.project.key, [cursor.source, e.sequence]);
      stores.use("private").append({
        kind: "hub", fields: { ...scope(s), step: e.type, call: keyed(s.project.key, e.eventId) },
        edges: [], fidelity: "metadata", provenance: "journal",
      }, identity, identity);
      after = e.sequence;
    }
    execute(s.db, "UPDATE importer SET cursor=? WHERE source=? AND lease=?", after, cursor.source, cursor.lease);
    stores.fresh();
    return { ...cursor, after, end: "open" };
  });
}
