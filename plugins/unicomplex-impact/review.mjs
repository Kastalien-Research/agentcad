// Opt-in, owner-local request authority. No archive, ranking or network access
// on the edit path. An enrolled check that cannot run must never look empty.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function scopeReview(project, host, input) {
  const root = join(dirname(project.file), "project-memory-v1");
  const enabled = join(root, "review.enabled");
  if (!lstatSync(enabled, { throwIfNoEntry: false })) return {};
  if (!["claude", "codex"].includes(host)) throw new Error("Missing wiki client identity.");
  const session = input.session_id;
  const address = [project.id, project.worktree, host, session];
  const storageId = session && "review-" + createHash("sha256").update(JSON.stringify(address)).digest("hex");
  return {
    storageId,
    checkRequests(modules) {
      try {
        const authority = readFileSync(enabled, "utf8").trim();
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
        const db = new DatabaseSync(join(root, "review.sqlite"), { readOnly: true });
        try {
          db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=300; BEGIN");
          const binding = db.prepare(`
            SELECT s.actor FROM sessions s, identity i
            WHERE i.project=? AND i.root=? AND i.authority=?
              AND s.worktree=? AND s.host=? AND s.session=? AND s.child=?
              AND s.expires>? AND s.active=1
          `).get(project.id, project.root, authority, project.worktree, host,
            session, input.agent_id ?? "", Date.now());
          if (!binding) throw new Error("Unbound");
          const rows = db.prepare(`
            SELECT position, id AS request, author, task AS channel, body AS message, modules
            FROM requests WHERE target=? AND arrived IS NOT NULL AND ack IS NULL AND retired=0 ORDER BY position
          `).all(binding.actor);
          return rows.flatMap(({ modules: names, ...request }) =>
            JSON.parse(names).filter(name => modules.includes(name)).map(module => ({ ...request, module })));
        } finally { db.close(); }
      } catch {
        throw new Error("Cannot verify directed requests. Check the current Unicomplex review binding and retry.");
      }
    },
  };
}
