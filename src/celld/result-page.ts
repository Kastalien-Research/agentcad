import { createHash } from 'node:crypto';
import { CelldError, rejection, type HubEventV1 } from './contracts.js';
import type { JsonValue } from './canonical-json.js';
import type { HubHandler } from '../hub/hub-handler.js';

// Leave room for the result envelope inside Code Mode's 24,000-character
// limit. Never return a prefix of an array disguised as a complete result.
const BUDGET = 22_000;
const pageKeys = {
  list_problems: ['problems', 'id'],
  list_impacts: ['impacts', 'impactId'],
  read_channel: ['messages', 'id'],
  read_workspace_events: ['events', 'sequence'],
} as const;

export type HubPage = Record<string, unknown>;
type Row = Record<string, JsonValue> | HubEventV1;

/** Only Code Mode has the tool-result limit. HTTP journal readers advance by
 * complete event sequence and must never receive an empty fragment page. */
export function forCodeMode(handler: HubHandler): HubHandler {
  return {
    async handle(agentId, operation, args, principal) {
      const result = await handler.handle(agentId, operation, args, principal);
      if (!result || typeof result !== 'object' || !('coordination' in result)) return result;
      const coordination = result.coordination as Record<string, JsonValue> | undefined;
      if (coordination?.backend !== 'celld' || operation === 'create_workspace') return result;
      if (coordination.commandId !== undefined) {
        const { coordination: _metadata, ...body } = result;
        return mutationReceipt(body, coordination);
      }
      return resultPage(operation, args, result);
    },
  };
}

/** A successful large write must not look like an ambiguous transport
 * failure. Preserve its receipt. The committed events are the readback. */
export function mutationReceipt(result: HubPage, coordination: Record<string, JsonValue>): HubPage {
  const ordinary = { ...result, coordination };
  const first = coordination.firstEventSequence;
  if (typeof first !== 'number' || JSON.stringify(ordinary).length <= BUDGET) return ordinary;
  return {
    coordination, resultTooLarge: true,
    readWorkspaceEvents: { after: first - 1, limit: 1 },
    ...(result.impactCount === undefined ? {} : {
      impactCount: result.impactCount,
      listImpacts: { changeId: (result.change as { changeId: string }).changeId },
    }),
  };
}

/** Keep the original filters, spreading next into the next read. The last
 * complete ID/sequence is the exclusive cursor. One exceptional record can
 * span calls, fenced by its digest so updates cannot splice two revisions. */
export function resultPage(operation: string, args: HubPage, result: HubPage): HubPage {
  if (!Object.hasOwn(pageKeys, operation)) return result;
  const [name, key] = pageKeys[operation as keyof typeof pageKeys];
  const rows = result[name] as Row[];
  if (!Array.isArray(rows)) return result;
  const { [name]: _rows, ...meta } = result;
  const id = (row: Row) => (row as Record<string, unknown>)[key];
  const more = result.next !== undefined;
  const next = (row: Row) => ({ after: id(row), fragment: undefined });
  let size = JSON.stringify(meta).length;
  let count = 0;
  for (const row of rows) {
    const json = JSON.stringify(row);
    size += json.length + 1;
    if (count === 0 && (args.fragment !== undefined || size > BUDGET)) {
      const digest = createHash('sha256').update(json).digest('hex');
      const token = args.fragment === undefined ? digest + ':0' : args.fragment;
      const offset = typeof token === 'string' ? Number(token.slice(digest.length + 1)) : NaN;
      if (token !== digest + ':' + offset || !Number.isSafeInteger(offset) || offset < 0 ||
          offset >= json.length || /[\uDC00-\uDFFF]/.test(json[offset]!)) {
        throw new CelldError(rejection('REVISION_CONFLICT', 'Record changed or invalid fragment. Restart this read.'));
      }
      // JSON strings can double in size on escaping. Never split a surrogate pair.
      let end = Math.min(offset + 9_000, json.length);
      if (end < json.length && /[\uDC00-\uDFFF]/.test(json[end]!)) end--;
      const continuation = end < json.length ? { after: args.after, fragment: digest + ':' + end }
        : rows.length > 1 || more ? next(row) : undefined;
      return {
        ...meta, count: 0, next: continuation,
        fragment: { digest, offset, length: json.length, json: json.slice(offset, end) },
      };
    }
    if (size > BUDGET) break;
    count++;
  }
  if (args.fragment !== undefined) {
    throw new CelldError(rejection('REVISION_CONFLICT', 'Record no longer present. Restart this read.'));
  }
  if (count === rows.length && !more) return result;
  return { ...meta, [name]: rows.slice(0, count), count, next: next(rows[count - 1]!) };
}
