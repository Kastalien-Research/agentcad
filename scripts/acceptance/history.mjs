// A request can recur verbatim. Read the original evidence and Git history
// into a connection-local view. Never delete a plan or rewrite a receipt.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { historicalAcceptance } from "../../plugins/unicomplex-impact/accepted.mjs";
import { livePolicy } from "../enforcement/settings.mjs";
import { onMainHistory } from "../enforcement/snapshot.mjs";
import { digest } from "./files.mjs";

export function laterBase(cwd, accepted, base) {
  // The accepted tip itself still needs its original checks for publication.
  return accepted !== base && onMainHistory(cwd, accepted, base);
}

export function openHistory(db, project, original) {
  db.exec(`
    CREATE TEMP TABLE retired_pins(pin TEXT PRIMARY KEY);
    CREATE TEMP VIEW active_plans AS
      SELECT p.rowid AS ordinal, p.* FROM plans p
      WHERE NOT EXISTS (SELECT 1 FROM retired_pins r WHERE r.pin=p.pin);
  `);
  if (!project.managed || !project.sourceArgs || !original?.base) return;
  const source = digest(original.source);
  const resolve = db.prepare("SELECT rowid AS ordinal, inventory FROM plans WHERE source=? AND pin=?");
  const retire = db.prepare(`INSERT OR IGNORE INTO retired_pins
    SELECT p.pin FROM plans p WHERE p.source=? AND (
      (p.rowid<=? AND p.inventory=?) OR
      ((p.rowid<=? OR json_extract(p.manifest,'$.base') IN (?,?)) AND
        NOT EXISTS (SELECT 1 FROM attempts t WHERE t.pin=p.pin) AND
        NOT EXISTS (SELECT 1 FROM implementation_starts s WHERE s.pin=p.pin))
    )`);
  let verifier, deployment;
  try {
    for (const row of db.prepare("SELECT receipt FROM acceptances ORDER BY rowid").iterate()) {
      const { approval } = JSON.parse(row.receipt);
      if (approval?.sourceId !== source || !laterBase(project.cwd, approval.revision, original.base)) continue;
      deployment ??= livePolicy(project);
      verifier ??= new DatabaseSync(join(deployment.policy.state, "reviews.sqlite"), { readOnly: true });
      const stored = verifier.prepare("SELECT envelope FROM completions WHERE id=?").get(approval.reviewId);
      if (!stored) continue;
      const { receipt } = historicalAcceptance(project.state, deployment.pub, project, JSON.parse(stored.envelope));
      const a = receipt.approval;
      if (a.sourceId !== source || a.revision !== approval.revision || a.reviewId !== approval.reviewId) continue;
      const selected = resolve.get(source, receipt.selected.pin);
      if (!selected?.inventory) continue;
      // Retire matching attempts through the selected pin. Also leave out
      // unused proposals and publication-only replays on that parent/child.
      // A later start, a failed later measurement or conflicting inventory
      // stays active even when an earlier acceptance is in the same history.
      retire.run(source, selected.ordinal, selected.inventory, selected.ordinal, a.base, a.revision);
    }
  } catch {
    // An unavailable verifier, malformed record or uncertain history must
    // never relax the checks for ongoing work.
    db.exec("DELETE FROM retired_pins");
  } finally { verifier?.close(); }
}
