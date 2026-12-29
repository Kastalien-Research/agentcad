// A read-only view of addressable requests in the independent coordination
// registry. No optional evidence store, network request or client token needed.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export function deliveryRoute(project, host, input) {
  const file = project.file + ".contacts.json";
  if (!existsSync(file)) return { input };
  const child = input.agent_id ?? "";
  const marker = JSON.parse(readFileSync(file, "utf8"));
  if (marker.version !== 1 || marker.enrollment !== project.id || marker.root !== project.root) {
    throw new Error("Review the scoped request binding for this checkout.");
  }
  if (!marker.trees.includes(project.worktree)) return { input };
  const identity = [project.worktree, host, input.session_id, child];
  const key = createHash("sha256").update(JSON.stringify([marker.authority, ...identity])).digest("hex");
  return {
    input: { ...input, agent_id: key },
    pending(modules) {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(marker.file, { readOnly: true });
      try {
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=750; BEGIN");
        const authority = db.prepare("SELECT uid,features FROM control WHERE id=1").get();
        if (authority?.uid !== marker.authority || !authority.features.split(",").includes("contacts")) throw new Error("Stale authority");
        const bindings = db.prepare(`SELECT DISTINCT actor FROM grants
          WHERE tree=? AND host=? AND native=? AND child=? AND role='agent'
            AND revoked=0 AND expires>? AND instr(','||rights||',', ',contacts,')>0`).all(...identity, Date.now());
        if (bindings.length !== 1) throw new Error("Bind the recipient before editing.");
        const rows = db.prepare(`SELECT r.position,r.id,r.author,r.problem AS channel,r.body,r.modules
          FROM requests r JOIN assignments t ON t.problem=r.problem AND t.generation=r.generation
          WHERE r.target=? AND r.ack IS NULL AND r.retired=0 AND t.active=1 ORDER BY r.position`).all(bindings[0].actor);
        return rows.flatMap(({ modules: scopes, ...request }) =>
          JSON.parse(scopes).filter(scope => modules.includes(scope))
            .map(module => ({ module, ...request })));
      } catch {
        throw new Error("Scoped channel check unavailable. Verify the project, host and session binding, then retry.");
      } finally { db.close(); }
    },
  };
}
