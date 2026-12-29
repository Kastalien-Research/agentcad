import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The mandatory boundary reads only local coordination state. No RPC,
// optional vault attachments, model calls or archive-derived receipts.
export function reviewScope(
  project: { state: string; id: string; worktree: string; root: string },
  host: string,
  input: { session_id?: string; agent_id?: string },
) {
  const pointer = join(project.state, project.id, "reviews-v1.json");
  if (!existsSync(pointer)) return;
  const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const child = input.agent_id || "parent";
  const namespace = digest([project.id, project.worktree, host, input.session_id, child]);
  return {
    namespace,
    pending(modules: string[]) {
      const { authority, home } = JSON.parse(readFileSync(pointer, "utf8"));
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
      const db = new DatabaseSync(join(home, "authority.sqlite"), { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN");
        const settings = JSON.parse(String(db.prepare("SELECT data FROM project WHERE id=1").get()?.data));
        const owner = db
          .prepare(
            "SELECT binding FROM grants WHERE host=? AND native=? AND child=? AND tree=? AND revoked=0 AND expires>?",
          )
          .all(host, input.session_id ?? "", child, project.worktree, Date.now())
          .map((r) => JSON.parse(String(r.binding)))
          .find((a) => a.roles.includes("coordinate"));
        const info = statSync(project.worktree, { bigint: true });
        if (
          settings.authority !== authority ||
          settings.project !== project.id ||
          settings.root !== project.root ||
          !settings.policy.enabled.includes("coordination") ||
          owner?.treeKey !== digest([project.worktree, String(info.dev), String(info.ino)])
        ) {
          throw new Error("Cannot verify this session's coordination binding. Reconnect before retrying.");
        }
        // Reverse questions remain in the consumer's channel. For a producer
        // with a current assignment, deliver them before touching its modules.
        const pending = db
          .prepare(
            `
        SELECT m.position,m.author,m.id AS request,coalesce(d.hub,x.task) AS channel,
          m.text AS message,coalesce(p.modules,d.modules) AS targets
        FROM messages m JOIN exchanges x ON x.id=m.exchange
        JOIN duties d ON d.task=x.task AND x.generation=d.generation
        LEFT JOIN duties p ON p.task=? AND p.owner=x.producer AND p.owner=m.target AND p.lease>?
        WHERE m.target=? AND m.ack IS NULL AND m.wants=1 AND d.lease>?
          AND (x.producer=? OR ? IS NULL OR d.task=?)
        ORDER BY m.position`,
          )
          .all(
            owner.task ?? null,
            Date.now(),
            owner.actor,
            Date.now(),
            owner.actor,
            owner.task ?? null,
            owner.task ?? null,
          );
        return pending.flatMap(({ targets, ...m }) =>
          modules
            .filter((module) => JSON.parse(String(targets)).includes(module))
            .map((module) => ({ ...m, module })),
        );
      } finally {
        db.close();
      }
    },
  };
}
