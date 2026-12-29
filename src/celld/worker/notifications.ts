import type { JsonValue } from '../canonical-json.js';
import { rejection } from '../errors.js';
import { JOURNAL_STATE } from './journal.js';
import type { CellSqlStorage } from './runtime-types.js';

// Internal query. The public cursor and MCP response belong to the Hub. Read
// membership, a fixed head and the corresponding window in one transaction.
// Neither an idle poll nor a replay needs any channel text or the full snapshot.
export function notifications(sql: CellSqlStorage, workspaceId: string, actorId: string, args: Record<string, JsonValue>) {
  const member = sql.exec(
    `SELECT EXISTS (
       SELECT 1 FROM cell_meta AS c, json_each(c.value, '$.members') AS m
       WHERE c.key IN ('state', ?) AND json_extract(c.value, '$.workspace.id') = ? AND m.key = ?
     ) AS allowed, (SELECT value FROM cell_meta WHERE key = 'revision') AS revision`,
    JOURNAL_STATE, workspaceId, actorId,
  ).one();
  const revision = Number(member.revision);
  const common = { revision, replayed: false };
  if (member.revision === null || Number(member.allowed) !== 1) {
    return { ...common, outcome: 'rejected', rejection: rejection('NOT_WORKSPACE_MEMBER', 'Membership required') };
  }
  const { after, limit } = args;
  const head = Number(sql.exec('SELECT COALESCE(MAX(sequence), 0) AS n FROM events').one().n);
  if ((after !== null && (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after > head)) ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    return { ...common, outcome: 'rejected', rejection: rejection('VALIDATION_FAILED', 'Invalid notification window') };
  }
  const result = { workspaceId, agentId: actorId, head };
  if (after === null || after === head) {
    return { ...common, outcome: 'accepted', result: { ...result, rows: [] } };
  }

  // Counting the range is cheap relative to reading it. Checking continuity
  // before filtering prevents an omitted row being mistaken for quiet time.
  const count = sql.exec('SELECT COUNT(*) AS n FROM events WHERE sequence > ? AND sequence <= ?', after, head).one();
  if (Number(count.n) !== head - after) throw new Error('Incomplete workspace journal');
  const rows = sql.exec(
    `SELECT sequence, event_id AS eventId, occurred_at AS timestamp,
            json_extract(data_json, '$.impact.targetAgentId') AS target,
            json_extract(data_json, '$.impact.impactId') AS impactId
     FROM events
     WHERE type = 'impact_detected' AND sequence > ? AND sequence <= ?
       AND (json_extract(data_json, '$.impact.targetAgentId') = ?
            OR json_type(data_json, '$.impact.targetAgentId') IS NOT 'text')
     ORDER BY sequence LIMIT ?`,
    after, head, actorId, limit + 1,
  ).toArray();
  return { ...common, outcome: 'accepted', result: { ...result, rows } };
}
