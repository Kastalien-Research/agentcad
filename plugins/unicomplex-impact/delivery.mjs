import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { recordTransport } from "./notices.mjs";

// Adapted from Unicomplex PR 49 (969dd5e) for main's impact_detected
// feed. A new enrollment and a resumed legacy cursor use the same binding.
export async function subscription(db, client, scope, binding, oldCursor) {
  const name = "impact_detected";
  const key = JSON.stringify([binding, scope.workspaceId, scope.agentId, name]);
  db.exec(`CREATE TABLE IF NOT EXISTS handoff_watch (
    binding TEXT PRIMARY KEY, cursor TEXT NOT NULL, pending TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0, owner TEXT, deadline INTEGER NOT NULL DEFAULT 0
  )`);
  const find = db.prepare("SELECT * FROM handoff_watch WHERE binding = ?");
  const current = () => find.get(key);
  if (!current()) {
    const cursor = oldCursor || await client.initialImpactCursor(scope);
    // Bootstrap first. An occurrence during the read may be seen twice, but
    // cannot fall between recovery and the start of the live stream.
    const pending = oldCursor ? [] : (await client.attention(scope)).map(({ impactId }) => ({ impactId }));
    db.prepare("INSERT OR IGNORE INTO handoff_watch(binding,cursor,pending) VALUES (?,?,?)")
      .run(key, cursor, JSON.stringify(pending));
  }

  const claim = db.prepare(`UPDATE handoff_watch SET owner = ?, deadline = ?
    WHERE binding = ? AND generation = ? AND deadline <= ?`);
  const finish = db.prepare(`UPDATE handoff_watch SET cursor = ?, pending = ?, generation = generation + 1,
    owner = NULL, deadline = 0 WHERE binding = ? AND owner = ?`);
  const release = db.prepare("UPDATE handoff_watch SET owner=NULL, deadline=0 WHERE binding=? AND owner=?");
  let reconcile = true;

  // No database lock spans the RPC or the host's queue call. Competing
  // watchers reload the durable position even after a lost compare-and-swap.
  // If a process dies after queueing, the event can be delivered again.
  async function step(emit, now = Date.now) {
    const row = current();
    if (row.deadline > now()) return 500;
    let pending = JSON.parse(row.pending);
    let cursor = row.cursor;
    let wait = 0;
    let nextReconcile = reconcile;
    if (!pending.length) {
      const page = await client.poll(scope, cursor);
      const changed = cursor !== page.cursor || page.truncated;
      if (!reconcile && !changed) return page.wait;
      // An impact cursor advances across *all* journal entries. Use that
      // same high-water mark for channel wakeups. No second idle poller.
      const inbox = await client.inbox(scope, "queue");
      nextReconcile = inbox.messages.length === 8;
      if (!changed && !inbox.messages.length) {
        reconcile = false;
        return page.wait;
      }
      cursor = page.cursor;
      pending = page.truncated ? inbox.impacts.map(({ impactId }) => ({ impactId })) : page.notices;
      pending.push(...inbox.messages);
      wait = page.wait;
    }
    const owner = randomUUID();
    const at = now();
    // The host queue has a 30 second timeout. A dead watcher cannot own a
    // session indefinitely, and a late response cannot commit a newer lease.
    if (!claim.run(owner, at + 45_000, key, row.generation, at).changes) return 250;
    try {
      if (pending.length) await emit(pending.shift());
      db.exec("BEGIN IMMEDIATE");
      try {
        const committed = finish.run(cursor, JSON.stringify(pending), key, owner).changes;
        // Keep the existing enrollment cursor usable across plugin upgrades.
        if (committed && Array.isArray(binding) && oldCursor && !pending.length) {
          db.prepare("UPDATE sessions SET cursor=? WHERE host=? AND session_id=? AND agent_id=?")
            .run(cursor, ...binding, scope.agentId);
        }
        db.exec("COMMIT");
        if (!committed) return 250;
        // An existing notice can precede this watcher's initial cursor.
        // Until its delivery or backlog is durable, a lost lease or a
        // failed send must retry even if the journal never moves again.
        reconcile = nextReconcile;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return pending.length ? 0 : wait;
    } catch (error) {
      release.run(key, owner);
      throw error;
    }
  }
  return { name, step };
}

// The original change carries a source agent but no source problem ID.
// Notify that actor's active channels. If unassigned, leave the failure
// in the affected channel, alongside the required impact discussion.
async function reportFailure(client, scope, teamRunId, row) {
  let sender;
  let after = 0;
  while (!sender) {
    const { events } = await client.data("readWorkspaceEvents", { ...scope, after, limit: 100 });
    if (!events?.length || events.at(-1).sequence <= after) throw new Error("Missing change.");
    sender = events.find(e => e.type === "work_change_recorded" && e.data.change?.changeId === row.changeId)?.data.change.agentId;
    after = events.at(-1).sequence;
  }
  const { problems } = await client.data("listProblems", { ...scope, status: "in-progress" });
  const channels = problems.filter(p => p.assignedTo === sender).map(p => p.id);
  if (!channels.length) channels.push(row.targetProblemId);
  for (const problemId of channels) {
    const id = "delivery-" + createHash("sha256").update(JSON.stringify([scope.workspaceId, row.impactId, problemId])).digest("hex");
    const content = "Unicomplex delivery failed for impact " + row.impactId + " from change " + row.changeId +
      " to " + scope.agentId + ". Retrying. Check pending status and discuss in " + row.targetProblemId + ".";
    const result = await client.data("postMessage", { ...scope, problemId, command: { id, teamRunId }, content });
    if (result.message?.id !== "msg:" + id) throw new Error("Missing delivery failure receipt.");
  }
}

export async function watch(db, client, scope, binding, cursor, teamRunId, emit) {
  let queue, reported;
  for (;;) {
    try {
      queue ??= await subscription(db, client, scope, binding, cursor);
      const wait = await queue.step(async notice => {
        const { impactId } = notice;
        const inbox = await client.inbox(scope, "queue");
        // A synchronous hook may have already forced discussion and
        // acknowledgment while a queue failure was being retried.
        let row = impactId ? inbox.impacts.find(r => r.impactId === impactId) :
          inbox.messages.find(m => m.messageId === notice.messageId && m.problemId === notice.problemId);
        if (!impactId && !row) {
          const result = await client.data("readChannel", { ...scope, ...notice });
          const saved = result.messages?.find(m => m.id === notice.messageId);
          if (saved?.recipientAgentId === scope.agentId && saved.delivery?.queuedAt) return;
          throw new Error("Unconfirmed channel position.");
        }
        if (impactId && !row) {
          // An old cursor can point at a detection that was withdrawn
          // before delivery. The separate addressed message carries its
          // withdrawal. Never pin the cursor to the obsolete detection.
          const result = await client.data("listImpacts", { ...scope, targetAgentId: scope.agentId });
          row = result.impacts.find(r => r.impactId === impactId && r.targetAgentId === scope.agentId);
          if (!row) throw new Error("Missing committed impact.");
          if (row.status === "withdrawn" && row.withdrawnAt && row.withdrawnBy) return;
          if (row.status !== "acknowledged") throw new Error("Unconfirmed impact position.");
          if (!row.clearedBy || row.severity !== "blocking") return;
        }
        if (row.delivery?.queuedAt && !row.clearedBy) return;
        const id = impactId || row.messageId;
        try { await emit(notice); }
        catch (error) {
          if (reported !== id) {
            console.error("Unicomplex delivery failed for", id, "Retaining cursor and retrying.");
            if (inbox.transport) await recordTransport(client.data, scope, teamRunId, "queueFailedAt", [row]);
            else await reportFailure(client, scope, teamRunId, row);
            reported = id;
          }
          throw error;
        }
        if (inbox.transport && !row.clearedBy) await recordTransport(client.data, scope, teamRunId, "queuedAt", [row]);
      });
      if (wait) await delay(wait);
    } catch (error) {
      // Includes stale binaries, queue rejection, transient enrollment /
      // transport failures and malformed pages. Never log a command or token.
      console.error("Unicomplex watcher retrying after", error.code ?? error.name);
      await delay(2000);
    }
  }
}
