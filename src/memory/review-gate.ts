// Independent of the optional history and model adapters. Only the owner
// writes this pointer. A missing route under an installed review policy
// may never silently satisfy a governed edit.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

type Project = { state: string; id: string; root: string; worktree: string };
type Input = { session_id?: string; agent_id?: string; turn_id?: string };
type Pending = {
  position: number;
  id: string;
  modules: string[];
  channel: string;
  sender: string;
  body: string;
};

export function review(project: Project, host: string | undefined, input: Input) {
  let pointer: string;
  try {
    pointer = readFileSync(join(project.state, project.id, "review.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot check the scoped request binding.");
  }
  const child = input.agent_id ?? "";

  function read<T>(operation: (db: DatabaseSync, user: { principal: string; grant: string }) => T) {
    let db: DatabaseSync | undefined;
    try {
      const { root, authority } = JSON.parse(pointer);
      const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      db = new sqlite.DatabaseSync(join(root, "control.sqlite"), { readOnly: true });
      db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF; BEGIN");
      const info = db
        .prepare("SELECT * FROM config WHERE marker=? AND authority=? AND source=?")
        .get(project.id, authority, realpathSync(project.root));
      if (!info || !JSON.parse(String(info.policy)).features.includes("coordinate")) throw new Error();
      const row = db
        .prepare(
          `SELECT profile FROM routes JOIN permits USING(grant_id)
        WHERE tree=? AND host=? AND native=? AND child=? AND active=1`,
        )
        .get(project.worktree, host ?? "", input.session_id ?? "", child);
      if (!row) throw new Error();
      const user = JSON.parse(String(row.profile));
      if (user.expires <= Date.now() || !user.wiki || !user.roles.includes("coordinate")) throw new Error();
      return operation(db, user);
    } catch {
      throw new Error("Scoped request check unavailable. Restore the host binding and retry.");
    } finally {
      db?.close();
    }
  }

  // SessionStart may precede binding. Later edits must resolve the same
  // current grant again under the wiki session lock. A different grant has
  // no context receipts, even if a host reused the native session ID.
  let grant: string | undefined;
  try {
    grant = read((_db, user) => user.grant);
  } catch {
    /* pending rejects unbound edits */
  }
  return {
    scope: createHash("sha256")
      .update(JSON.stringify([project.id, project.worktree, host, child, grant]))
      .digest("hex"),
    pending(modules: string[]) {
      return read((db, user) => {
        if (!grant || grant !== user.grant) throw new Error();
        const incoming = db
          .prepare(
            `SELECT m.seq position,m.id,m.modules,m.sender,w.channel,m.body FROM messages m
          JOIN works w USING(work,generation) WHERE active=1 AND recipient=? AND ask=1 AND acked IS NULL ORDER BY seq`,
          )
          .all(user.principal);
        return incoming
          .map((m) => ({ ...m, modules: JSON.parse(String(m.modules)) }) as Pending)
          .filter((m) => m.modules.some((name) => modules.includes(name)));
      });
    },
  };
}
