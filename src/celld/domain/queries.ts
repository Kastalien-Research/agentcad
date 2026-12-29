/**
 * Read-only WorkspaceCell queries (RFC 0001 §Operation surface).
 *
 * Pure functions over the aggregate state. `read_workspace_events` is NOT
 * here — the event journal is a Worker-side table and the replay authority;
 * queries here answer from the snapshot only.
 */

import type { JsonValue } from '../canonical-json.js';
import { rejection, type CelldRejection } from '../errors.js';
import type { CellWorkspaceState } from './state.js';

export type QueryOutcome =
  | { ok: true; result: Record<string, JsonValue> }
  | { ok: false; rejection: CelldRejection };

// Locate the cursor before mutable filters (an acknowledged impact can leave
// the pending list while its owner is working through the next page).
function after<T>(rows: T[], cursor: JsonValue | undefined, id: (row: T) => string): T[] | undefined {
  if (cursor === undefined) return rows;
  const at = rows.findIndex(item => id(item) === cursor);
  return at === -1 ? undefined : rows.slice(at + 1);
}

export const badCursor = (): QueryOutcome =>
  ({ ok: false, rejection: rejection('VALIDATION_FAILED', 'Unknown cursor for this collection') });

export interface ChannelRead {
  problemId: string;
  since?: number;
  after?: string;
  messageId?: string;
  impactId?: string;
  limit?: number;
}

export function query(
  state: CellWorkspaceState | null,
  operation: string,
  actorId: string,
  payload: Record<string, JsonValue>,
  journalChannel?: (filter: ChannelRead) => QueryOutcome,
): QueryOutcome {
  if (state === null) {
    return { ok: false, rejection: rejection('WORKSPACE_NOT_INITIALIZED', 'Workspace cell state is not initialized') };
  }
  if (!Object.hasOwn(state.members, actorId)) {
    return {
      ok: false,
      rejection: rejection('NOT_WORKSPACE_MEMBER', `Agent ${actorId} is not a member of workspace ${state.workspace.id}`),
    };
  }

  switch (operation) {
    case 'list_problems': {
      const status = payload.status;
      const sorted = Object.values(state.problems)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const rest = after(sorted, payload.after, p => p.id);
      if (!rest) return badCursor();
      if (payload.includeIntents !== undefined && typeof payload.includeIntents !== 'boolean') {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', 'includeIntents must be boolean') };
      }
      const problems = rest
        .filter(p => status === undefined || p.status === status)
        .filter(p => payload.assignedTo === undefined || p.assignedTo === payload.assignedTo)
        .filter(p => payload.problemId === undefined || p.id === payload.problemId)
        .map(p => payload.includeIntents
          ? { ...p, intents: Object.values(state.intents).filter(intent => intent.problemId === p.id) }
          : p);
      return { ok: true, result: { problems: problems as unknown as JsonValue, count: problems.length } };
    }
    case 'read_channel': {
      const problemId = payload.problemId;
      if (typeof problemId !== 'string' || problemId.length === 0) {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', `'problemId' must be a non-empty string`) };
      }
      if (!Object.hasOwn(state.problems, problemId)) {
        return { ok: false, rejection: rejection('NOT_FOUND', `Problem not found: ${problemId}`, { problemId }) };
      }
      const since = payload.since === undefined ? -Infinity
        : typeof payload.since === 'string' ? Date.parse(payload.since) : NaN;
      if (Number.isNaN(since)) {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Invalid channel timestamp') };
      }
      const { limit, after: cursor, messageId, impactId } = payload;
      if ((cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) ||
          (messageId !== undefined && (typeof messageId !== 'string' || messageId === '')) ||
          (impactId !== undefined && (typeof impactId !== 'string' || impactId === '')) ||
          (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1))) {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Invalid channel selector or limit') };
      }
      if (journalChannel) {
        return journalChannel({ problemId, since: Number.isFinite(since) ? since : undefined, after: cursor, messageId, impactId, limit });
      }
      const rest = after(state.channels[problemId] ?? [], cursor, m => m.id);
      if (!rest) return badCursor();
      const all = rest
        .filter(m => since === -Infinity || Date.parse(m.timestamp) > since)
        .filter(m => messageId === undefined || m.id === messageId)
        .filter(m => impactId === undefined || m.impactId === impactId);
      // Only the first read selects a tail. Sliding it on a continuation
      // could skip messages appended between pages.
      const messages = limit === undefined || cursor !== undefined ? all : all.slice(-limit);
      return {
        ok: true,
        result: { problemId, messages: messages as unknown as JsonValue, count: messages.length, total: all.length },
      };
    }
    case 'list_impacts': {
      const targetAgentId = payload.targetAgentId;
      const status = payload.status;
      if (payload.needsAttention !== undefined && typeof payload.needsAttention !== 'boolean') {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', 'needsAttention must be boolean') };
      }
      if (payload.headersOnly !== undefined && typeof payload.headersOnly !== 'boolean') {
        return { ok: false, rejection: rejection('VALIDATION_FAILED', 'headersOnly must be boolean') };
      }
      const sorted = Object.values(state.impacts)
        .sort((a, b) => a.detectedAt.localeCompare(b.detectedAt) || a.impactId.localeCompare(b.impactId));
      const rest = after(sorted, payload.after, i => i.impactId);
      if (!rest) return badCursor();
      const impacts = rest
        .filter(i => targetAgentId === undefined || i.targetAgentId === targetAgentId)
        .filter(i => payload.targetProblemId === undefined || i.targetProblemId === payload.targetProblemId)
        .filter(i => !payload.needsAttention || (i.targetAgentId === actorId && i.status === 'pending') ||
          i.openQuestions?.some(q => q.recipientAgentId === actorId))
        .filter(i => payload.impactId === undefined || i.impactId === payload.impactId)
        .filter(i => payload.changeId === undefined || i.changeId === payload.changeId)
        .filter(i => payload.sourceAgentId === undefined || state.changes[i.changeId]?.agentId === payload.sourceAgentId)
        .filter(i => status === undefined || i.status === status)
        .map(i => {
          const sourceAgentId = state.changes[i.changeId]!.agentId;
          if (!payload.headersOnly) return { ...i, sourceAgentId };
          const { impactId, changeId, targetAgentId, targetProblemId, targetIntentGeneration, status } = i;
          const question = i.openQuestions?.find(q => q.recipientAgentId === actorId);
          return {
            impactId, changeId, sourceAgentId, targetAgentId, targetProblemId, targetIntentGeneration, status,
            ...(question ? { questionId: question.messageId } : {}),
          };
        });
      return { ok: true, result: { impacts: impacts as unknown as JsonValue, count: impacts.length } };
    }
    case 'workspace_status': {
      const problems = Object.values(state.problems);
      const byStatus: Record<string, number> = {};
      for (const p of problems) byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
      return {
        ok: true,
        result: {
          workspace: state.workspace as unknown as JsonValue,
          members: Object.values(state.members) as unknown as JsonValue,
          problemCounts: byStatus,
          problemCount: problems.length,
          intentCount: Object.keys(state.intents).length,
          pendingImpactCount: Object.values(state.impacts).filter(i => i.status === 'pending').length,
        },
      };
    }
    case 'workspace_digest': {
      const open = Object.values(state.problems).filter(p => p.status === 'open' || p.status === 'in-progress');
      const pendingImpacts = Object.values(state.impacts).filter(i => i.status === 'pending');
      return {
        ok: true,
        result: {
          workspace: state.workspace as unknown as JsonValue,
          members: Object.values(state.members) as unknown as JsonValue,
          activeProblems: open as unknown as JsonValue,
          pendingImpacts: pendingImpacts as unknown as JsonValue,
          recentMessages: Object.entries(state.channels)
            .flatMap(([problemId, messages]) => messages.slice(-3).map(m => ({ problemId, ...m })))
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
            .slice(-10) as unknown as JsonValue,
        },
      };
    }
    default:
      return { ok: false, rejection: rejection('VALIDATION_FAILED', `Unknown cell query: ${operation}`, { operation }) };
  }
}
