import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { impactEvent, retryable } from "./hub.mjs";

// Client-owned offsets. Preserve the old enrollment's sessions.cursor, whose
// scope belongs to impact_detected. A different feed gets its own bootstrap
// and a pending-work reconciliation, never an old cursor in a new scope.
export async function subscription(db, client, scope, binding, oldCursor) {
  const name = await client.preferredEvent();
  const key = JSON.stringify([binding, scope.workspaceId, scope.agentId, name]);
  db.exec(`CREATE TABLE IF NOT EXISTS handoff_watch (
    binding TEXT PRIMARY KEY, cursor TEXT NOT NULL, pending TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0, owner TEXT, deadline INTEGER NOT NULL DEFAULT 0
  )`);
  const find = db.prepare("SELECT * FROM handoff_watch WHERE binding = ?");
  const current = () => find.get(key);
  if (!current()) {
    const resume = name === impactEvent && oldCursor;
    const cursor = resume || await client.initialImpactCursor(scope, name);
    // Bootstrap first. An occurrence during the read may be seen twice, but
    // cannot fall between recovery and the start of the live stream.
    const pending = resume ? [] : await client.attention(scope, name);
    db.prepare("INSERT OR IGNORE INTO handoff_watch(binding,cursor,pending) VALUES (?,?,?)")
      .run(key, cursor, JSON.stringify(pending));
  }

  const claim = db.prepare(`UPDATE handoff_watch SET owner = ?, deadline = ?
    WHERE binding = ? AND generation = ? AND deadline <= ?`);
  const finish = db.prepare(`UPDATE handoff_watch SET cursor = ?, pending = ?, generation = generation + 1,
    owner = NULL, deadline = 0 WHERE binding = ? AND owner = ?`);
  const release = db.prepare("UPDATE handoff_watch SET owner=NULL, deadline=0 WHERE binding=? AND owner=?");

  // No database lock spans the RPC or the host's queue call. Competing
  // watchers reload the durable position even after a lost compare-and-swap.
  // If a process dies after queueing, the event can be delivered again.
  async function step(emit, now = Date.now) {
    const row = current();
    if (row.deadline > now()) return 500;
    let pending = JSON.parse(row.pending);
    let cursor = row.cursor;
    let wait = 0;
    if (!pending.length) {
      const page = await client.poll(scope, cursor, name);
      if (cursor === page.cursor && !page.truncated) return page.wait;
      cursor = page.cursor;
      pending = page.truncated ? await client.attention(scope, name) : page.notices;
      wait = page.wait;
    }
    const owner = randomUUID();
    const at = now();
    // The host queue has a 30 second timeout. A dead watcher cannot own a
    // session indefinitely, and a late response cannot commit a newer lease.
    if (!claim.run(owner, at + 45_000, key, row.generation, at).changes) return 250;
    try {
      if (pending.length) await emit(pending.shift());
      if (!finish.run(cursor, JSON.stringify(pending), key, owner).changes) return 250;
      return pending.length ? 0 : wait;
    } catch (error) {
      release.run(key, owner);
      throw error;
    }
  }
  return { name, step };
}

export async function watch(subscription, emit) {
  for (;;) {
    try {
      const wait = await subscription.step(emit);
      if (wait) await delay(wait);
    } catch (error) {
      if (!retryable(error)) throw error;
      await delay(2000);
    }
  }
}
