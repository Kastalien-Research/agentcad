/**
 * Pure WorkspaceCell command reducer (RFC 0001 §Cell command semantics).
 *
 * `reduce(state, command, currentRevision)` decides one command: it returns
 * either an accepted outcome (post-state + event drafts + result) or a domain
 * rejection. It never throws for domain conditions — the Worker persists
 * rejections as receipts without advancing revision or sequence, and a THROW
 * out of the storage transaction would roll the receipt back too (probed
 * celld v0.1.0 behavior). It has no clock and no randomness: every timestamp
 * is the command's `issuedAt`, every generated ID derives from the command.
 *
 * `apply(state, event)` replays one event. The invariant — folding `apply`
 * over an accepted command's events from the prior state equals the reducer's
 * post-state — is covered by the reducer tests.
 */

import type { JsonValue } from '../canonical-json.js';
import { rejection, type CelldRejection } from '../errors.js';
import {
  impactId as impactIdFor,
  intentKey,
  type CellChannelMessage,
  type CellEventDraft,
  type CellMember,
  type CellProblem,
  type CellProblemStatus,
  type CellWorkspaceState,
  type ImpactMatchingReason,
  type ImpactSeverity,
  type ImpactV1,
  type NoticeDelivery,
  type WorkChangeV1,
  type WorkIntentV1,
} from './state.js';

export interface ReducerCommand {
  /** Set by the cell after verifying the deployment signature, never copied from payload. */
  verified?: boolean;
  /** Trusted Git observation for notification routing only. */
  publication?: { supervisor: string; tip: string; revisions: ReadonlySet<string> };
  verificationError?: string;
  commandId: string;
  operation: string;
  workspaceId: string;
  actorId: string;
  issuedAt: string;
  expectedRevision?: number;
  context: { teamRunId?: string; nativeTaskId?: string; processRunId?: string };
  payload: Record<string, JsonValue>;
}

export type ReducerOutcome =
  | {
      ok: true;
      state: CellWorkspaceState;
      events: CellEventDraft[];
      result: Record<string, JsonValue>;
    }
  | { ok: false; rejection: CelldRejection };

const TERMINAL_STATUSES: readonly CellProblemStatus[] = ['resolved', 'closed'];
const PROBLEM_STATUSES: readonly CellProblemStatus[] = ['open', 'in-progress', 'resolved', 'closed'];

// =============================================================================
// Payload validation helpers (VALIDATION_FAILED, never a throw)
// =============================================================================

function str(payload: Record<string, JsonValue>, key: string): string | CelldRejection {
  const v = payload[key];
  if (typeof v !== 'string' || v.length === 0) {
    return rejection('VALIDATION_FAILED', `'${key}' must be a non-empty string`, { key });
  }
  return v;
}

function optStr(payload: Record<string, JsonValue>, key: string): string | undefined | CelldRejection {
  const v = payload[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') return rejection('VALIDATION_FAILED', `'${key}' must be a string`, { key });
  return v;
}

function strArray(payload: Record<string, JsonValue>, key: string): string[] | CelldRejection {
  const v = payload[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some(item => typeof item !== 'string')) {
    return rejection('VALIDATION_FAILED', `'${key}' must be an array of strings`, { key });
  }
  return v as string[];
}

function isRejection(v: unknown): v is CelldRejection {
  return typeof v === 'object' && v !== null && 'code' in v && 'retryable' in v;
}

// =============================================================================
// Scope matching (RFC 0001 §Work intent and impact model)
// =============================================================================

function normalizeScope(scope: string): string[] {
  return scope.split('/').filter(seg => seg.length > 0);
}

/** Exact, ancestor, or descendant match at segment boundaries: a/b ~ a/b/c and a, never a/bc. */
export function scopesOverlap(a: string, b: string): boolean {
  const sa = normalizeScope(a);
  const sb = normalizeScope(b);
  if (sa.length === 0 || sb.length === 0) return false;
  const n = Math.min(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

// =============================================================================
// reduce
// =============================================================================

export function reduce(
  state: CellWorkspaceState | null,
  command: ReducerCommand,
  currentRevision: number,
): ReducerOutcome {
  const { operation, payload } = command;

  if (operation === 'create_workspace') {
    return createWorkspace(state, command);
  }

  if (state === null) {
    return {
      ok: false,
      rejection: rejection(
        'WORKSPACE_NOT_INITIALIZED',
        `Workspace ${command.workspaceId} has no initialized cell state`,
      ),
    };
  }

  if (state.members[command.actorId] === undefined) {
    if (operation === 'join_workspace') return joinWorkspace(state, command);
    return {
      ok: false,
      rejection: rejection(
        'NOT_WORKSPACE_MEMBER',
        `Agent ${command.actorId} is not a member of workspace ${command.workspaceId}`,
        { agentId: command.actorId },
      ),
    };
  }

  // Optimistic concurrency: an expectedRevision on any mutation must match.
  if (command.expectedRevision !== undefined && command.expectedRevision !== currentRevision) {
    return {
      ok: false,
      rejection: rejection(
        'REVISION_CONFLICT',
        `expectedRevision ${command.expectedRevision} does not match aggregate revision ${currentRevision}`,
        { expectedRevision: command.expectedRevision, aggregateRevision: currentRevision },
      ),
    };
  }

  switch (operation) {
    case 'join_workspace':
      return {
        ok: false,
        rejection: rejection(
          'ALREADY_WORKSPACE_MEMBER',
          `Agent ${command.actorId} is already a member of workspace ${command.workspaceId}`,
        ),
      };
    case 'create_problem':
      return createProblem(state, command);
    case 'claim_problem':
      return claimProblem(state, command);
    case 'update_problem':
      return updateProblem(state, command);
    case 'post_message':
      return postMessage(state, command);
    case 'record_delivery':
      return recordDelivery(state, command);
    case 'declare_work_intent':
      return declareWorkIntent(state, command);
    case 'record_work_change':
      return recordWorkChange(state, command);
    case 'acknowledge_impact':
      return acknowledgeImpact(state, command);
    default:
      return {
        ok: false,
        rejection: rejection('VALIDATION_FAILED', `Unknown cell mutation: ${operation}`, {
          operation,
        }),
      };
  }
}

// =============================================================================
// Command handlers
// =============================================================================

function createWorkspace(state: CellWorkspaceState | null, command: ReducerCommand): ReducerOutcome {
  if (state !== null) {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `Workspace ${command.workspaceId} is already initialized`),
    };
  }
  const name = str(command.payload, 'name');
  if (isRejection(name)) return { ok: false, rejection: name };
  const description = str(command.payload, 'description');
  if (isRejection(description)) return { ok: false, rejection: description };

  const member: CellMember = { agentId: command.actorId, role: 'coordinator', joinedAt: command.issuedAt };
  const workspace = {
    id: command.workspaceId,
    name,
    description,
    createdBy: command.actorId,
    createdAt: command.issuedAt,
    updatedAt: command.issuedAt,
  };
  const next: CellWorkspaceState = {
    schemaVersion: 'workspace-state-v1',
    workspace,
    members: { [command.actorId]: member },
    problems: {},
    channels: {},
    intents: {},
    impacts: {},
    changes: {},
  };
  return {
    ok: true,
    state: next,
    events: [
      {
        type: 'workspace_created',
        data: { workspace: workspace as unknown as JsonValue, creator: member as unknown as JsonValue } as Record<string, JsonValue>,
      },
    ],
    result: {
      workspaceId: command.workspaceId,
      name,
      description,
      createdBy: command.actorId,
      createdAt: command.issuedAt,
    },
  };
}

function joinWorkspace(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const member: CellMember = { agentId: command.actorId, role: 'contributor', joinedAt: command.issuedAt };
  const next = structuredClone(state);
  next.members[command.actorId] = member;
  next.workspace.updatedAt = command.issuedAt;
  return {
    ok: true,
    state: next,
    events: [
      {
        type: 'workspace_joined',
        data: { member: member as unknown as JsonValue, updatedAt: command.issuedAt } as Record<string, JsonValue>,
      },
    ],
    result: { workspaceId: command.workspaceId, agentId: command.actorId, role: 'contributor' },
  };
}

function createProblem(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const title = str(command.payload, 'title');
  if (isRejection(title)) return { ok: false, rejection: title };
  const description = str(command.payload, 'description');
  if (isRejection(description)) return { ok: false, rejection: description };

  const id = `prob:${command.commandId}`;
  if (state.problems[id] !== undefined) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED', `Problem ${id} already exists`) };
  }
  const problem: CellProblem = {
    id,
    workspaceId: command.workspaceId,
    title,
    description,
    createdBy: command.actorId,
    status: 'open',
    branchFromThought: 0,
    createdAt: command.issuedAt,
    updatedAt: command.issuedAt,
  };
  const next = structuredClone(state);
  next.problems[id] = problem;
  next.channels[id] = [];
  return {
    ok: true,
    state: next,
    events: [{ type: 'problem_created', data: { problem: problem as unknown as JsonValue } as Record<string, JsonValue> }],
    result: { problem: problem as unknown as JsonValue },
  };
}

function claimProblem(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const problemId = str(command.payload, 'problemId');
  if (isRejection(problemId)) return { ok: false, rejection: problemId };
  const problem = state.problems[problemId];
  if (problem === undefined) {
    return { ok: false, rejection: rejection('NOT_FOUND', `Problem not found: ${problemId}`, { problemId }) };
  }
  if (TERMINAL_STATUSES.includes(problem.status)) {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `Problem ${problemId} is ${problem.status}`, {
        problemId,
        status: problem.status,
      }),
    };
  }
  if (problem.assignedTo !== undefined) {
    return {
      ok: false,
      rejection: rejection('PROBLEM_ALREADY_CLAIMED', `Problem already claimed by ${problem.assignedTo}`, {
        problemId,
        assignedTo: problem.assignedTo,
      }),
    };
  }
  const branchIdInput = optStr(command.payload, 'branchId');
  if (isRejection(branchIdInput)) return { ok: false, rejection: branchIdInput };
  const branchId = branchIdInput ?? `${command.actorId}/${problemId}`;

  const next = structuredClone(state);
  const updated = next.problems[problemId] as CellProblem;
  updated.assignedTo = command.actorId;
  updated.status = 'in-progress';
  updated.branchId = branchId;
  updated.updatedAt = command.issuedAt;
  return {
    ok: true,
    state: next,
    events: [
      {
        type: 'problem_claimed',
        data: {
          problemId,
          assignedTo: command.actorId,
          branchId,
          status: 'in-progress',
          updatedAt: command.issuedAt,
        },
      },
    ],
    result: { problem: updated as unknown as JsonValue, branchId, branchFromThought: 0 },
  };
}

function updateProblem(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const problemId = str(command.payload, 'problemId');
  if (isRejection(problemId)) return { ok: false, rejection: problemId };
  const problem = state.problems[problemId];
  if (problem === undefined) {
    return { ok: false, rejection: rejection('NOT_FOUND', `Problem not found: ${problemId}`, { problemId }) };
  }
  const statusInput = optStr(command.payload, 'status');
  if (isRejection(statusInput)) return { ok: false, rejection: statusInput };
  if (statusInput !== undefined && !PROBLEM_STATUSES.includes(statusInput as CellProblemStatus)) {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `Invalid problem status: ${statusInput}`, { status: statusInput }),
    };
  }
  const status = statusInput as CellProblemStatus | undefined;
  const resolution = optStr(command.payload, 'resolution');
  if (isRejection(resolution)) return { ok: false, rejection: resolution };
  const output = command.payload.output;
  if (output !== undefined && (typeof output !== 'object' || output === null || Array.isArray(output))) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED', `'output' must be an object`) };
  }

  // A verified result cannot be overwritten by an ordinary status update.
  if (TERMINAL_STATUSES.includes(problem.status)) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED', 'A completed problem is immutable. Create a follow-up.') };
  }
  if (status === undefined || !TERMINAL_STATUSES.includes(status)) {
    if (resolution !== undefined || output !== undefined || command.payload.completion !== undefined) {
      return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Only a verified completion may record output or resolution.') };
    }
  }
  if (status !== undefined && TERMINAL_STATUSES.includes(status)) {
    if (problem.assignedTo !== command.actorId) {
      return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Only the assigned owner may complete this problem.') };
    }
    const intent = state.intents[intentKey(command.actorId, problemId)];
    if (!intent || intent.teamRunId !== command.context.teamRunId || Date.parse(intent.leaseUntil) <= Date.parse(command.issuedAt)) {
      return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Completion requires the current owner and active work intent.') };
    }
    {
      const cited = command.payload.intentGeneration;
      if (typeof cited !== 'number' || cited !== intent.generation) {
        return {
          ok: false,
          rejection: rejection(
            'WORK_INTENT_GENERATION_STALE',
            `Completion cited intent generation ${String(cited)} but the current generation is ${intent.generation}`,
            { citedGeneration: (cited ?? null) as JsonValue, currentGeneration: intent.generation },
          ),
        };
      }
      const pendingBlocking = Object.values(state.impacts)
        .filter(
          impact =>
            impact.targetAgentId === command.actorId &&
            impact.targetProblemId === problemId &&
            impact.severity === 'blocking' &&
            impact.status === 'pending',
        )
        .map(impact => impact.impactId)
        .sort();
      if (pendingBlocking.length > 0) {
        return {
          ok: false,
          rejection: rejection(
            'BLOCKING_IMPACT_UNACKNOWLEDGED',
            `Completion blocked by ${pendingBlocking.length} unacknowledged blocking impact(s)`,
            { impactIds: pendingBlocking },
          ),
        };
      }
    }
  }

  if (status && TERMINAL_STATUSES.includes(status) && (!command.verified || !output || !command.payload.completion)) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED',
      'Completion held. Use the host verification hook for direct use and opposite-family adversarial review. ' + (command.verificationError ?? '')) };
  }
  const next = structuredClone(state);
  const updated = next.problems[problemId] as CellProblem;
  if (command.verified) updated.completion = command.payload.completion;
  if (status !== undefined) updated.status = status;
  if (resolution !== undefined) updated.resolution = resolution;
  if (output !== undefined) updated.output = output as Record<string, JsonValue>;
  updated.updatedAt = command.issuedAt;

  const data: Record<string, JsonValue> = { problemId, updatedAt: command.issuedAt };
  if (status !== undefined) data.status = status;
  if (resolution !== undefined) data.resolution = resolution;
  if (output !== undefined) data.output = output;
  if (updated.completion) data.completion = updated.completion;
  return {
    ok: true,
    state: next,
    events: [{ type: 'problem_status_changed', data }],
    result: { problem: updated as unknown as JsonValue },
  };
}

function postMessage(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const problemId = str(command.payload, 'problemId');
  if (isRejection(problemId)) return { ok: false, rejection: problemId };
  const content = str(command.payload, 'content');
  if (isRejection(content)) return { ok: false, rejection: content };
  if (state.problems[problemId] === undefined) {
    return { ok: false, rejection: rejection('NOT_FOUND', `Problem not found: ${problemId}`, { problemId }) };
  }
  const problem = state.problems[problemId]!;
  const target = optStr(command.payload, 'recipientAgentId');
  if (isRejection(target)) return { ok: false, rejection: target };
  if (target !== undefined && (!target || target === command.actorId || !Object.hasOwn(state.members, target))) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Address another workspace member.') };
  }
  const recipient = target ?? (problem.status === 'in-progress' ? problem.assignedTo : undefined);
  const message: CellChannelMessage = {
    id: `msg:${command.commandId}`,
    agentId: command.actorId,
    ...(recipient && recipient !== command.actorId && {
      recipientAgentId: recipient, delivery: { recordedAt: command.issuedAt },
    }),
    content,
    timestamp: command.issuedAt,
  };
  const next = structuredClone(state);
  (next.channels[problemId] ??= []).push(message);
  return {
    ok: true,
    state: next,
    events: [
      {
        type: 'message_posted',
        data: { problemId, message: message as unknown as JsonValue } as Record<string, JsonValue>,
      },
    ],
    result: { problemId, message: message as unknown as JsonValue,
      notice: message.delivery ? 'Recorded. Delivery unconfirmed. Check readChannel for transport progress.'
        : 'Recorded in the channel only. No other recipient was selected.' },
  };
}

// A change records its author, not a source problem. Prefer an active
// assignment of that author, with the affected channel as the fallback.
function senderChannel(state: CellWorkspaceState, sender: string, affected: string): string {
  return Object.keys(state.problems).sort().find(id =>
    state.problems[id]?.assignedTo === sender && state.problems[id]?.status === 'in-progress') ?? affected;
}

// Observations are append-only hints from the addressed session. They grant
// no rights. In particular a queued notification is not an acknowledgment.
function recordDelivery(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const { stage, notices } = command.payload;
  const invalid = () => ({ ok: false as const,
    rejection: rejection('VALIDATION_FAILED', 'Expected notifications addressed to this actor and a transport stage.') });
  if ((stage !== 'queueFailedAt' && stage !== 'queuedAt' && stage !== 'hookOfferedAt') ||
      !Array.isArray(notices) || !notices.length || notices.length > 16 ||
      (stage === 'queueFailedAt' && notices.length !== 1)) return invalid();
  const next = structuredClone(state);
  const events: CellEventDraft[] = [];
  const recorded: string[] = [];
  for (const item of notices) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid();
    const { noticeId, problemId } = item;
    if (typeof noticeId !== 'string' || typeof problemId !== 'string' || recorded.includes(noticeId) ||
        !Object.hasOwn(next.problems, problemId)) return invalid();
    const impact = noticeId.startsWith('imp:') ? next.impacts[noticeId] : undefined;
    const message = noticeId.startsWith('msg:') ? next.channels[problemId]?.find(m => m.id === noticeId) : undefined;
    if (impact ? impact.targetProblemId !== problemId || impact.targetAgentId !== command.actorId
      : message?.recipientAgentId !== command.actorId) return invalid();
    const row = impact ?? message!;
    const delivery = row.delivery ?? { recordedAt: impact?.detectedAt ?? message!.timestamp };
    recorded.push(noticeId);
    if (delivery[stage]) continue;
    delivery[stage] = command.issuedAt;
    row.delivery = delivery;
    events.push({ type: 'notice_delivery_recorded',
      data: { problemId, noticeId, recipientAgentId: command.actorId, stage, delivery: delivery as unknown as JsonValue } });
    // Record a single targeted warning in the same transaction. A broken
    // sender transport must never generate an infinite chain of warnings.
    if (stage !== 'queueFailedAt' || message?.failureOf) continue;
    const sender = impact ? next.changes[impact.changeId]?.agentId : message?.agentId;
    if (!sender || sender === command.actorId) continue;
    const channel = senderChannel(next, sender, problemId);
    const warning: CellChannelMessage = {
      id: `msg:${command.commandId}`, agentId: command.actorId, recipientAgentId: sender, failureOf: noticeId,
      timestamp: command.issuedAt, delivery: { recordedAt: command.issuedAt },
      content: 'Unicomplex delivery failed for ' + noticeId + ' in ' + problemId +
        '. Retrying. Check transport progress and the affected channel.',
    };
    (next.channels[channel] ??= []).push(warning);
    events.push({ type: 'message_posted', data: { problemId: channel, message: warning as unknown as JsonValue } });
  }
  return { ok: true, state: next, events, result: { stage, recorded } };
}

function declareWorkIntent(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const problemId = str(command.payload, 'problemId');
  if (isRejection(problemId)) return { ok: false, rejection: problemId };
  if (state.problems[problemId] === undefined) {
    return { ok: false, rejection: rejection('NOT_FOUND', `Problem not found: ${problemId}`, { problemId }) };
  }
  if (TERMINAL_STATUSES.includes(state.problems[problemId]!.status)) {
    return { ok: false, rejection: rejection('VALIDATION_FAILED', 'Completed scopes are immutable. Create a follow-up.') };
  }
  const leaseUntil = str(command.payload, 'leaseUntil');
  if (isRejection(leaseUntil)) return { ok: false, rejection: leaseUntil };
  // An unparseable lease makes `Date.parse(leaseUntil) <= now` permanently
  // false in impact matching — the intent would never expire.
  if (Number.isNaN(Date.parse(leaseUntil))) {
    return {
      ok: false,
      rejection: rejection(
        'VALIDATION_FAILED',
        `leaseUntil must be a parseable ISO-8601 timestamp, got: ${leaseUntil}`,
        { leaseUntil },
      ),
    };
  }
  const readScopes = strArray(command.payload, 'readScopes');
  if (isRejection(readScopes)) return { ok: false, rejection: readScopes };
  const writeScopes = strArray(command.payload, 'writeScopes');
  if (isRejection(writeScopes)) return { ok: false, rejection: writeScopes };
  const contractRefs = strArray(command.payload, 'contractRefs');
  if (isRejection(contractRefs)) return { ok: false, rejection: contractRefs };
  const assumptionIds = strArray(command.payload, 'assumptionIds');
  if (isRejection(assumptionIds)) return { ok: false, rejection: assumptionIds };
  const branchId = optStr(command.payload, 'branchId');
  if (isRejection(branchId)) return { ok: false, rejection: branchId };
  const teamRunId = command.context.teamRunId;
  if (teamRunId === undefined) {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `declare_work_intent requires command context.teamRunId`),
    };
  }

  const key = intentKey(command.actorId, problemId);
  const existing = state.intents[key];
  const intent: WorkIntentV1 = {
    intentId: key,
    workspaceId: command.workspaceId,
    problemId,
    agentId: command.actorId,
    teamRunId,
    readScopes,
    writeScopes,
    contractRefs,
    assumptionIds,
    leaseUntil,
    generation: existing === undefined ? 1 : existing.generation + 1,
    declaredAt: existing?.declaredAt ?? command.issuedAt,
    updatedAt: command.issuedAt,
  };
  if (command.context.nativeTaskId !== undefined) intent.nativeTaskId = command.context.nativeTaskId;
  if (command.context.processRunId !== undefined) intent.processRunId = command.context.processRunId;
  if (branchId !== undefined) intent.branchId = branchId;

  const next = structuredClone(state);
  next.intents[key] = intent;
  return {
    ok: true,
    state: next,
    events: [
      { type: 'work_intent_declared', data: { intent: intent as unknown as JsonValue } as Record<string, JsonValue> },
    ],
    result: { intent: intent as unknown as JsonValue },
  };
}

// Only a verified terminal command can have stored a completion. The
// original coordinator remains the contact for ordinary and legacy work.
function completionSupervisor(state: CellWorkspaceState, problem: CellProblem): string {
  const saved = problem.completion;
  if (saved && typeof saved === 'object' && !Array.isArray(saved) && typeof saved.signed === 'string') {
    try {
      const claim = JSON.parse(saved.signed);
      if (claim.version === 'uc.review/2' && claim.workspaceId === state.workspace.id &&
          claim.update?.problemId === problem.id && typeof claim.supervisor === 'string' &&
          Object.hasOwn(state.members, claim.supervisor)) return claim.supervisor;
    } catch { /* No usable supervisor on an older result. */ }
  }
  return state.workspace.createdBy;
}

function recordWorkChange(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const kind = str(command.payload, 'kind');
  if (isRejection(kind)) return { ok: false, rejection: kind };
  const summary = str(command.payload, 'summary');
  if (isRejection(summary)) return { ok: false, rejection: summary };
  const severityInput = str(command.payload, 'severity');
  if (isRejection(severityInput)) return { ok: false, rejection: severityInput };
  if (severityInput !== 'blocking' && severityInput !== 'advisory') {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `'severity' must be 'blocking' or 'advisory'`, {
        severity: severityInput,
      }),
    };
  }
  const severity = severityInput as ImpactSeverity;
  const scopes = strArray(command.payload, 'scopes');
  if (isRejection(scopes)) return { ok: false, rejection: scopes };
  const contractRefs = strArray(command.payload, 'contractRefs');
  if (isRejection(contractRefs)) return { ok: false, rejection: contractRefs };
  const assumptionIds = strArray(command.payload, 'assumptionIds');
  if (isRejection(assumptionIds)) return { ok: false, rejection: assumptionIds };

  const changeId = `chg:${command.commandId}`;
  const change: WorkChangeV1 = {
    changeId,
    workspaceId: command.workspaceId,
    agentId: command.actorId,
    kind,
    summary,
    scopes,
    contractRefs,
    assumptionIds,
    severity,
    recordedAt: command.issuedAt,
  };

  // Match active, unexpired intents of OTHER agents. Iteration is sorted for
  // determinism; one impact per intent, keyed (changeId, targetAgentId,
  // targetProblemId, intentGeneration) — intents are stored one per
  // (agent, problem), so keys are unique within a change and the completion
  // gate (which filters by targetProblemId) sees every impacted problem.
  const issuedAtMs = Date.parse(command.issuedAt);
  const impacts: ImpactV1[] = [];
  const finished = new Map<string, CellProblem>();
  const intentIds = Object.keys(state.intents).sort();
  for (const id of intentIds) {
    const intent = state.intents[id] as WorkIntentV1;
    if (intent.agentId === command.actorId) continue;
    const problem = state.problems[intent.problemId]!;
    const terminal = TERMINAL_STATUSES.includes(problem.status);
    if (!terminal && Date.parse(intent.leaseUntil) <= issuedAtMs) continue;

    const reasons: ImpactMatchingReason[] = [];
    for (const ref of contractRefs) {
      if (intent.contractRefs.includes(ref)) reasons.push({ kind: 'contractRef', source: ref, target: ref });
    }
    for (const assumption of assumptionIds) {
      if (intent.assumptionIds.includes(assumption)) {
        reasons.push({ kind: 'assumptionId', source: assumption, target: assumption });
      }
    }
    const intentScopes = [...intent.readScopes, ...intent.writeScopes];
    for (const changeScope of scopes) {
      for (const intentScope of intentScopes) {
        if (scopesOverlap(changeScope, intentScope)) {
          reasons.push({ kind: 'scope', source: changeScope, target: intentScope });
        }
      }
    }
    if (reasons.length === 0) continue;
    if (terminal) {
      // A completed result can still be awaiting publication. Keep the
      // overlap visible even after its lease expires, once per problem.
      finished.set(problem.id, problem);
      continue;
    }

    const impact: ImpactV1 = {
      impactId: impactIdFor(changeId, intent.agentId, intent.problemId, intent.generation),
      changeId,
      targetAgentId: intent.agentId,
      targetProblemId: intent.problemId,
      targetIntentGeneration: intent.generation,
      severity,
      status: 'pending',
      delivery: { recordedAt: command.issuedAt },
      matchingReasons: reasons,
      detectedAt: command.issuedAt,
    };
    if (intent.nativeTaskId !== undefined) impact.targetNativeTaskId = intent.nativeTaskId;
    impacts.push(impact);
  }

  const notices: CellEventDraft[] = [];
  const next = structuredClone(state);
  const previewLimit = 10;
  const recent = [...finished.values()].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const overlaps: NonNullable<WorkChangeV1['finishedOverlaps']> = [];
  const unpublished: typeof overlaps = [];
  const groups = new Map<string, typeof overlaps>();
  for (const problem of recent) {
    const row = { problemId: problem.id, status: problem.status, assignedTo: problem.assignedTo ?? null };
    const supervisor = completionSupervisor(state, problem);
    const revision = problem.output?.revision;
    if (command.publication?.supervisor === supervisor && typeof revision === 'string' &&
        problem.completion && command.publication.revisions.has(revision)) {
      overlaps.push({ ...row, publishedOn: command.publication.tip });
      continue;
    }
    overlaps.push(row);
    unpublished.push(row);
    if (severity !== 'blocking') continue;
    const group = groups.get(supervisor) ?? [];
    group.push(row);
    groups.set(supervisor, group);
  }
  // Preserve every match in the journal. Put one addressed warning in
  // each supervisor's most recent affected channel, never one per task.
  for (const [supervisor, group] of groups) {
    const first = group[0]!;
    const messageId = `msg:finished:${notices.length}:${command.commandId}`;
    const listing = group.slice(0, previewLimit).map(item => item.problemId + ' (' + item.status + ')');
    const message: CellChannelMessage = {
      id: messageId, agentId: command.actorId, recipientAgentId: supervisor, finishedOverlapOf: changeId,
      timestamp: command.issuedAt, delivery: { recordedAt: command.issuedAt },
      content: 'Blocking report ' + changeId + ' overlaps ' + group.length + ' finished task(s) you supervise. ' +
        'No one was held for those tasks. Review before publication. Most recent matches include ' + listing.join(', ') +
        '. Use listImpacts with finishedChangeId for the full list. The reporter wrote ' + JSON.stringify(summary),
    };
    first.supervisor = supervisor;
    first.messageId = messageId;
    (next.channels[first.problemId] ??= []).push(message);
    notices.push({ type: 'message_posted', data: { problemId: first.problemId, message: message as unknown as JsonValue } });
  }
  const summaryChange = { ...change };
  if (overlaps.length) change.finishedOverlaps = overlaps;
  next.changes[changeId] = change;
  const sortedImpacts = [...impacts].sort((a, b) => a.impactId.localeCompare(b.impactId));
  for (const impact of sortedImpacts) next.impacts[impact.impactId] = impact;

  const events: CellEventDraft[] = [
    { type: 'work_change_recorded', data: { change: change as unknown as JsonValue } as Record<string, JsonValue> },
    ...sortedImpacts.map(impact => ({
      type: 'impact_detected',
      data: { impact: impact as unknown as JsonValue } as Record<string, JsonValue>,
    })),
    ...notices,
  ];
  return {
    ok: true,
    state: next,
    events,
    result: {
      change: summaryChange as unknown as JsonValue,
      impactIds: sortedImpacts.map(impact => impact.impactId),
      impactCount: sortedImpacts.length,
      ...(change.finishedOverlaps && {
        finishedOverlapCount: unpublished.length,
        publishedCount: overlaps.length - unpublished.length,
        finishedNoticeCount: notices.length,
        finishedOverlaps: unpublished.slice(0, previewLimit) as unknown as JsonValue,
        notice: 'No one was held for the finished tasks.' + (notices.length
          ? ' Supervisor notices were recorded in the affected channels. Delivery is unconfirmed.' : ''),
      }),
    },
  };
}

function acknowledgeImpact(state: CellWorkspaceState, command: ReducerCommand): ReducerOutcome {
  const id = str(command.payload, 'impactId');
  if (isRejection(id)) return { ok: false, rejection: id };
  const impact = state.impacts[id];
  if (impact === undefined) {
    return { ok: false, rejection: rejection('NOT_FOUND', `Impact not found: ${id}`, { impactId: id }) };
  }
  if (command.payload.disposition === 'withdrawn') {
    const source = state.changes[impact.changeId];
    const operator = command.verified === true && command.payload.detectedAt === impact.detectedAt;
    const sender = source?.agentId === command.actorId && command.payload.completion === undefined;
    if (!source || (!sender && !operator) || impact.targetAgentId === command.actorId ||
        impact.severity !== 'blocking' || impact.status !== 'pending' || impact.respondedAt) {
      return { ok: false, rejection: rejection('VALIDATION_FAILED',
        'Only the originating sender or authenticated owner can withdraw an unanswered blocking impact.') };
    }
    const note = str(command.payload, 'note');
    if (isRejection(note)) return { ok: false, rejection: note };
    if (!note.trim()) return { ok: false, rejection: rejection('VALIDATION_FAILED', 'A withdrawal reason is required.') };
    const event: CellEventDraft = { type: 'impact_withdrawn', data: {
      impactId: id, targetAgentId: impact.targetAgentId, withdrawnBy: command.actorId,
      withdrawalNote: note, withdrawnAt: command.issuedAt,
      ...(operator && { operatorWithdrawal: command.payload.completion as JsonValue }),
    } };
    const notice = postMessage(apply(state, event)!, { ...command, payload: {
      problemId: impact.targetProblemId, recipientAgentId: impact.targetAgentId,
      content: 'Blocking impact ' + id + ' was withdrawn before a response. This releases only that hold. ' +
        'The work still requires independent review. The recorded reason was ' + JSON.stringify(note),
    } });
    if (!notice.ok) return notice;
    return { ok: true, state: notice.state, events: [event, ...notice.events],
      result: { impact: notice.state.impacts[id] as unknown as JsonValue } };
  }
  if (command.payload.disposition === 'cleared') {
    const source = state.changes[impact.changeId];
    const operator = command.verified === true && command.payload.respondedAt === impact.respondedAt;
    if (!source || (!operator && source.agentId !== command.actorId) || impact.targetAgentId === command.actorId ||
        impact.severity !== 'blocking' || impact.status !== 'pending' || !impact.respondedAt) {
      return { ok: false, rejection: rejection('VALIDATION_FAILED',
        'Only the originating sender can clear a blocking impact after the recipient responds.') };
    }
    const note = str(command.payload, 'note');
    if (isRejection(note)) return { ok: false, rejection: note };
    const data = { impactId: id, targetAgentId: impact.targetAgentId,
      clearedBy: command.actorId, clearanceNote: note, acknowledgedAt: command.issuedAt,
      ...(operator && { operatorClearance: command.payload.completion as JsonValue }) };
    const event: CellEventDraft = { type: 'impact_acknowledged', data };
    const next = apply(state, event)!;
    return { ok: true, state: next, events: [event], result: { impact: next.impacts[id] as unknown as JsonValue } };
  }
  if (impact.targetAgentId !== command.actorId) {
    return {
      ok: false,
      rejection: rejection(
        'VALIDATION_FAILED',
        `Only the targeted agent (${impact.targetAgentId}) may acknowledge impact ${id}`,
        { impactId: id, targetAgentId: impact.targetAgentId },
      ),
    };
  }
  if (impact.status !== 'pending' || impact.respondedAt) {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', impact.status === 'withdrawn'
        ? `Impact ${id} was withdrawn` : `Impact ${id} was already answered`, { impactId: id }),
    };
  }
  const disposition = str(command.payload, 'disposition');
  if (isRejection(disposition)) return { ok: false, rejection: disposition };
  if (disposition !== 'accepted' && disposition !== 'not_applicable') {
    return {
      ok: false,
      rejection: rejection('VALIDATION_FAILED', `'disposition' must be 'accepted' or 'not_applicable'`, {
        disposition,
      }),
    };
  }
  const note = optStr(command.payload, 'note');
  if (isRejection(note)) return { ok: false, rejection: note };

  if (impact.severity === 'blocking') {
    const data: Record<string, JsonValue> = { impactId: id, disposition, respondedAt: command.issuedAt };
    if (note !== undefined) data.note = note;
    const event: CellEventDraft = { type: 'impact_responded', data };
    const responded = apply(state, event)!;
    const sender = state.changes[impact.changeId]?.agentId;
    if (!sender) return { ok: false, rejection: rejection('NOT_FOUND', 'Missing originating change.') };
    // Save an ordinary addressed notification atomically with the response.
    // A sender may already be idle or have a long native turn in progress.
    // The response body stays on the impact and in the affected channel.
    const notice = postMessage(responded, { ...command, payload: {
      problemId: senderChannel(state, sender, impact.targetProblemId), recipientAgentId: sender,
      content: 'Blocking response recorded for ' + id + ' in ' + impact.targetProblemId +
        '. Review the response and discussion before clearing. Managed senders can use read_response.',
    } });
    if (!notice.ok) return notice;
    return { ok: true, state: notice.state, events: [event, ...notice.events],
      result: { impact: notice.state.impacts[id] as unknown as JsonValue } };
  }

  const next = structuredClone(state);
  const updated = next.impacts[id] as ImpactV1;
  updated.status = 'acknowledged';
  updated.disposition = disposition;
  updated.acknowledgedAt = command.issuedAt;
  if (note !== undefined) updated.note = note;

  const data: Record<string, JsonValue> = {
    impactId: id,
    disposition,
    acknowledgedAt: command.issuedAt,
  };
  if (note !== undefined) data.note = note;
  return {
    ok: true,
    state: next,
    events: [{ type: 'impact_acknowledged', data }],
    result: { impact: updated as unknown as JsonValue },
  };
}

// =============================================================================
// apply — event replay
// =============================================================================

export interface AppliedCellEvent {
  type: string;
  data: Record<string, JsonValue>;
}

/** Replays one event. Throws on malformed journals — replay is trusted input. */
export function apply(state: CellWorkspaceState | null, event: AppliedCellEvent): CellWorkspaceState {
  if (event.type === 'workspace_created') {
    const workspace = event.data.workspace as unknown as CellWorkspaceState['workspace'];
    const creator = event.data.creator as unknown as CellMember;
    return {
      schemaVersion: 'workspace-state-v1',
      workspace: structuredClone(workspace),
      members: { [creator.agentId]: structuredClone(creator) },
      problems: {},
      channels: {},
      intents: {},
      impacts: {},
      changes: {},
    };
  }
  if (state === null) throw new Error(`Cannot apply ${event.type} before workspace_created`);
  const next = structuredClone(state);
  switch (event.type) {
    case 'workspace_joined': {
      const member = event.data.member as unknown as CellMember;
      next.members[member.agentId] = structuredClone(member);
      next.workspace.updatedAt = event.data.updatedAt as string;
      return next;
    }
    case 'problem_created': {
      const problem = event.data.problem as unknown as CellProblem;
      next.problems[problem.id] = structuredClone(problem);
      next.channels[problem.id] = [];
      return next;
    }
    case 'problem_claimed': {
      const problem = next.problems[event.data.problemId as string];
      if (problem === undefined) throw new Error(`problem_claimed for unknown problem ${String(event.data.problemId)}`);
      problem.assignedTo = event.data.assignedTo as string;
      problem.branchId = event.data.branchId as string;
      problem.status = event.data.status as CellProblemStatus;
      problem.updatedAt = event.data.updatedAt as string;
      return next;
    }
    case 'problem_status_changed': {
      const problem = next.problems[event.data.problemId as string];
      if (problem === undefined) {
        throw new Error(`problem_status_changed for unknown problem ${String(event.data.problemId)}`);
      }
      if (event.data.status !== undefined) problem.status = event.data.status as CellProblemStatus;
      if (event.data.resolution !== undefined) problem.resolution = event.data.resolution as string;
      if (event.data.output !== undefined) problem.output = event.data.output as Record<string, JsonValue>;
      if (event.data.completion !== undefined) problem.completion = event.data.completion;
      problem.updatedAt = event.data.updatedAt as string;
      return next;
    }
    case 'message_posted': {
      const message = event.data.message as unknown as CellChannelMessage;
      (next.channels[event.data.problemId as string] ??= []).push(structuredClone(message));
      return next;
    }
    case 'notice_delivery_recorded': {
      const id = event.data.noticeId as string;
      const row = next.impacts[id] ?? next.channels[event.data.problemId as string]?.find(m => m.id === id);
      if (!row) throw new Error('No such notice for delivery observation');
      row.delivery = structuredClone(event.data.delivery) as unknown as NoticeDelivery;
      return next;
    }
    case 'work_intent_declared': {
      const intent = event.data.intent as unknown as WorkIntentV1;
      next.intents[intent.intentId] = structuredClone(intent);
      return next;
    }
    case 'work_change_recorded': {
      const change = event.data.change as unknown as WorkChangeV1;
      next.changes[change.changeId] = structuredClone(change);
      return next;
    }
    case 'impact_detected': {
      const impact = event.data.impact as unknown as ImpactV1;
      next.impacts[impact.impactId] = structuredClone(impact);
      return next;
    }
    case 'impact_withdrawn': {
      const impact = next.impacts[event.data.impactId as string];
      if (!impact || impact.status !== 'pending' || impact.respondedAt) throw new Error('Unexpected impact withdrawal');
      impact.status = 'withdrawn';
      impact.withdrawnAt = event.data.withdrawnAt as string;
      impact.withdrawnBy = event.data.withdrawnBy as string;
      impact.withdrawalNote = event.data.withdrawalNote as string;
      return next;
    }
    case 'impact_responded':
    case 'impact_acknowledged': {
      const impact = next.impacts[event.data.impactId as string];
      if (impact === undefined) throw new Error(`impact_acknowledged for unknown impact ${String(event.data.impactId)}`);
      if (event.type === 'impact_responded') {
        impact.respondedAt = event.data.respondedAt as string;
      } else {
        impact.status = 'acknowledged';
        impact.acknowledgedAt = event.data.acknowledgedAt as string;
        if (event.data.clearedBy) {
          impact.clearedBy = event.data.clearedBy as string;
          impact.clearanceNote = event.data.clearanceNote as string;
        }
      }
      if (event.data.disposition !== undefined) impact.disposition = event.data.disposition as ImpactV1['disposition'];
      if (event.data.note !== undefined) impact.note = event.data.note as string;
      return next;
    }
    default:
      throw new Error(`Unknown cell event type: ${event.type}`);
  }
}
