import type { JsonValue } from '../canonical-json.js';
import { badCursor, type ChannelRead, type QueryOutcome } from '../domain/queries.js';
import type { CellChannelMessage, CellWorkspaceState } from '../domain/state.js';
import type { CellSqlBind, CellSqlRow, CellSqlStorage } from './runtime-types.js';

// Keep legacy cells in their original format. New cells keep history in the
// append-only journal. An old worker cannot mistake the smaller aggregate
// for a complete snapshot. Public v1 snapshots still have all channel data.
export const JOURNAL_STATE = 'state:journal-channels';
const MESSAGE = "type = 'message_posted'";
const CHANNEL = MESSAGE + " AND json_extract(data_json, '$.problemId') = ?";
const BY_ID = "json_extract(data_json, '$.message.id') = ?";

// Bound the bytes copied out of SQLite before applying Code Mode's public
// limit. An exceptionally long single event travels alone so it can be
// losslessly fragmented by the facade. SQL fragments are internal constants.
// Callers hold a read transaction across both reads.
export function eventWindow(
  sql: CellSqlStorage, columns: string, where: string, binds: CellSqlBind[], take: number, offset = 0,
): { rows: CellSqlRow[]; more: boolean } {
  const sizes = sql.exec(
    `SELECT sequence, length(CAST(data_json AS BLOB)) AS bytes FROM events WHERE ${where}
     ORDER BY sequence LIMIT ? OFFSET ?`, ...binds, take + 1, offset,
  ).toArray();
  let bytes = 0;
  let count = 0;
  for (const row of sizes) {
    bytes += Number(row.bytes);
    if (count >= take || (count > 0 && bytes > 64 * 1024)) break;
    count++;
  }
  if (!count) return { rows: [], more: false };
  const rows = sql.exec(
    `SELECT ${columns} FROM events WHERE ${where} AND sequence BETWEEN ? AND ? ORDER BY sequence`,
    ...binds, sizes[0]!.sequence, sizes[count - 1]!.sequence,
  ).toArray();
  if (rows.length !== count) throw new Error('Incomplete event window');
  return { rows, more: sizes.length > count };
}

function messageData(row: CellSqlRow): { problemId: string; message: CellChannelMessage } {
  return JSON.parse(String(row.data_json));
}

/** Read a verified member's channel, in journal order, without materializing
 * other channels or replaying previous pages. The cursor is located before
 * filters. The latest N is selected only once, never slid during a resume. */
export function channelPage(sql: CellSqlStorage, filter: ChannelRead): QueryOutcome {
  const { problemId, after, since, messageId, impactId, limit } = filter;
  let where = CHANNEL;
  const binds: CellSqlBind[] = [problemId];
  if (after !== undefined) {
    const cursor = sql.exec(`SELECT sequence FROM events WHERE ${CHANNEL} AND ${BY_ID}`, problemId, after).toArray();
    if (cursor.length !== 1) return badCursor();
    where += ' AND sequence > ?';
    binds.push(cursor[0]!.sequence);
  }
  if (since !== undefined) {
    // The facade stamps both occurred_at and the message with the same ISO UTC time.
    where += ' AND occurred_at > ?';
    binds.push(new Date(since).toISOString());
  }
  if (messageId !== undefined) {
    where += ' AND ' + BY_ID;
    binds.push(messageId);
  }
  if (impactId !== undefined) {
    where += " AND json_extract(data_json, '$.message.impactId') = ?";
    binds.push(impactId);
  }
  const total = Number(sql.exec(`SELECT COUNT(*) AS n FROM events WHERE ${where}`, ...binds).one().n);
  const offset = after === undefined && limit !== undefined ? Math.max(0, total - limit) : 0;
  const { rows, more } = eventWindow(sql, 'data_json', where, binds, 128, offset);
  const messages = rows.map(row => messageData(row).message);
  return {
    ok: true,
    result: {
      problemId, messages: messages as unknown as JsonValue, count: messages.length, total,
      ...(more ? { next: { after: messages.at(-1)!.id } } : {}),
    },
  };
}

/** Rebuild only for full dashboard snapshots or the recent-message digest. */
export function hydrateChannels(sql: CellSqlStorage, state: CellWorkspaceState, recent = false): void {
  for (const problemId of Object.keys(state.problems)) {
    state.channels[problemId] = [];
    if (recent) {
      const rows = sql.exec(`SELECT data_json FROM (
        SELECT sequence, data_json FROM events WHERE ${CHANNEL} ORDER BY sequence DESC LIMIT 3
      ) ORDER BY sequence`, problemId);
      state.channels[problemId] = rows.toArray().map(row => messageData(row).message);
    }
  }
  if (recent) return;
  let after = 0;
  for (;;) {
    const { rows, more } = eventWindow(sql, 'sequence, data_json', MESSAGE + ' AND sequence > ?', [after], 256);
    for (const row of rows) {
      const { problemId, message } = messageData(row);
      state.channels[problemId]!.push(message);
      after = Number(row.sequence);
    }
    if (!more) break;
  }
}
