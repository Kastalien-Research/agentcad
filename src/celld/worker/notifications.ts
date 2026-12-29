import type { JsonValue } from '../canonical-json.js';
import { rejection } from '../errors.js';
import { JOURNAL_STATE } from './journal.js';
import type { CellSqlStorage } from './runtime-types.js';

// An opening question is in the same commit as the original impact. Only
// later, explicitly linked channel messages need a separate notification.
const linked = `type = 'message_posted'
  AND json_extract(data_json, '$.message.impactId') IS NOT NULL
  AND json_extract(data_json, '$.message.opening') IS NOT 1`;
export const MESSAGE_NOTIFICATIONS_INDEX = `CREATE INDEX IF NOT EXISTS events_addressed ON events(sequence) WHERE ${linked}`;
const impactRows = `SELECT sequence, event_id AS eventId, occurred_at AS timestamp, type,
    json_extract(data_json, '$.impact.targetAgentId') AS target,
    json_extract(data_json, '$.impact.impactId') AS impactId, NULL AS messageId
  FROM events WHERE type = 'impact_detected'`;
const messageRows = `SELECT sequence, event_id AS eventId, occurred_at AS timestamp, type,
    json_extract(data_json, '$.message.recipientAgentId') AS target,
    json_extract(data_json, '$.message.impactId') AS impactId,
    json_extract(data_json, '$.message.id') AS messageId
  FROM events WHERE ${linked}`;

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
  const streams = args.includeMessages === true ? impactRows + ' UNION ALL ' + messageRows : impactRows;
  const rows = sql.exec(
    `SELECT * FROM (${streams})
     WHERE sequence > ? AND sequence <= ?
       AND (target = ? OR typeof(target) != 'text' OR trim(target) = '')
     ORDER BY sequence LIMIT ?`,
    after, head, actorId, limit + 1,
  ).toArray();
  return { ...common, outcome: 'accepted', result: { ...result, rows } };
}
