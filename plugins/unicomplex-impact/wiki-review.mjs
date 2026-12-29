// A coordinator opts in outside the checkout. Hooks only open the operational
// authority. They never read the history database, an impact cursor, or a transcript.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function scopedHook(project, input, host) {
  if (!project.id) return { input };
  const dir = join(project.state, project.id);
  const enabled = join(dir, "review-authority");
  if (!existsSync(enabled)) return { input };
  const child = input.agent_id || "";
  const identity = [project.id, project.worktree, host || "hook", input.session_id, child];
  const agent_id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return {
    input: { ...input, agent_id },
    pending(modules) {
      const { DatabaseSync } = require("node:sqlite");
      let db;
      try {
        db = new DatabaseSync(join(dir, "memory-v1/authority.sqlite"), { readOnly: true });
        db.exec("PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN");
        const config = JSON.parse(db.prepare("SELECT settings FROM config").get().settings);
        if (
          config.project !== project.id ||
          config.root !== project.root ||
          config.issuer !== readFileSync(enabled, "utf8") ||
          !config.features.includes("coordination")
        )
          throw Error();
        const bindings = db
          .prepare(
            `SELECT actor FROM sessions WHERE native=? AND child=? AND worktree=?
          AND (host=? OR ? IS NULL) AND expires>? AND revoked=0`,
          )
          .all(input.session_id, child, project.worktree, host ?? null, host ?? null, Date.now());
        if (bindings.length !== 1) throw Error();
        const rows = db
          .prepare(
            `SELECT m.position,m.modules,m.author,r.channel,m.id AS request,m.body AS text
          FROM messages m JOIN exchanges x ON x.id=m.exchangeId
          JOIN responsibilities r ON r.task=x.task AND r.generation=x.generation
          WHERE m.recipient=? AND m.request=m.id AND m.active=1 AND m.ack IS NULL
          AND x.route='channel' ORDER BY m.position`,
          )
          .all(bindings[0].actor);
        return rows
          .map((row) => ({ ...row, author: row.author ?? "Workspace", modules: JSON.parse(row.modules) }))
          .filter((row) => row.modules.some((m) => modules.includes(m)));
      } catch {
        throw new Error("Scoped request check unavailable. Verify the host binding and retry this change.");
      } finally {
        db?.close();
      }
    },
  };
}
