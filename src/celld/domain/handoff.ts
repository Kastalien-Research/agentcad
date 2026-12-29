import type { JsonValue } from '../canonical-json.js';
import { rejection, type CelldRejection } from '../errors.js';
import { intentKey, type CellChannelMessage, type CellWorkspaceState } from './state.js';

const invalid = (message: string) => rejection('VALIDATION_FAILED', message);

/** A producer can name a dependency that is invisible in paths and contracts.
 * Pin it to the actual reader and generation, never the next owner of a name. */
export function explicitContacts(
  state: CellWorkspaceState, actorId: string, at: number, contacts: JsonValue | undefined,
): Map<string, string> | CelldRejection {
  const reasons = new Map<string, string>();
  if (contacts === undefined) return reasons;
  if (!Array.isArray(contacts)) return invalid('alsoNotify must be an array of named dependencies');
  for (const contact of contacts) {
    if (!contact || typeof contact !== 'object' || Array.isArray(contact)) return invalid('Invalid dependency');
    const { problemId, agentId, intentGeneration, reason } = contact;
    if (typeof problemId !== 'string' || typeof agentId !== 'string' || agentId === actorId ||
        typeof intentGeneration !== 'number' || typeof reason !== 'string' || !reason.trim()) {
      return invalid('Each dependency needs another agentId, problemId, intentGeneration and reason');
    }
    const key = intentKey(agentId, problemId);
    const intent = state.intents[key];
    const task = state.problems[problemId];
    if (!intent || !task || intent.problemId !== problemId || intent.agentId !== agentId ||
        intent.generation !== intentGeneration || Date.parse(intent.leaseUntil) <= at ||
        task.status === 'resolved' || task.status === 'closed') {
      return rejection('WORK_INTENT_GENERATION_STALE', 'Named dependency is no longer active. Read the current intents.',
        { agentId, problemId, citedGeneration: intentGeneration });
    }
    if (reasons.has(key)) return invalid('Duplicate named dependency');
    reasons.set(key, reason);
  }
  return reasons;
}

/** Only the change author and affected reader can address each other through
 * this impact. Other workspace members may still post ordinary channel text. */
export function addressMessage(
  state: CellWorkspaceState, problemId: string, message: CellChannelMessage, payload: Record<string, JsonValue>,
): CelldRejection | undefined {
  const { impactId, replyTo, requestReply } = payload;
  if (payload.recipientAgentId !== undefined || payload.opening !== undefined) {
    return invalid('The Hub assigns the recipient and opening');
  }
  if (impactId === undefined && replyTo === undefined && requestReply === undefined) return;
  if (typeof impactId !== 'string' || !Object.hasOwn(state.impacts, impactId)) return invalid('Expected an existing impactId');
  if (requestReply !== undefined && typeof requestReply !== 'boolean') return invalid('requestReply must be boolean');
  if (!message.content.trim()) return invalid('An addressed message needs content');
  const impact = state.impacts[impactId]!;
  const author = state.changes[impact.changeId]!.agentId;
  if (impact.targetProblemId !== problemId || (message.agentId !== impact.targetAgentId && message.agentId !== author)) {
    return invalid('Use the affected task and a participant of this impact');
  }
  if (replyTo !== undefined) {
    if (typeof replyTo !== 'string' || !impact.openQuestions?.some(question =>
      question.messageId === replyTo && question.recipientAgentId === message.agentId)) {
      return invalid('replyTo must name an unanswered question addressed to you on this impact');
    }
    message.replyTo = replyTo;
  }
  message.impactId = impactId;
  message.recipientAgentId = message.agentId === author ? impact.targetAgentId : author;
  if (requestReply) message.requestReply = true;
}

/** Fold the same event on commit and replay. A reply answers exactly one
 * request. It has no bearing on acknowledgment, approval or task status. */
export function appendMessage(state: CellWorkspaceState, problemId: string, message: CellChannelMessage) {
  (state.channels[problemId] ??= []).push(message);
  if (!message.impactId) return;
  const impact = state.impacts[message.impactId]!;
  impact.lastMessageId = message.id;
  if (message.replyTo) {
    impact.openQuestions = impact.openQuestions!.filter(q => q.messageId !== message.replyTo);
    if (!impact.openQuestions.length) delete impact.openQuestions;
  }
  if (message.requestReply) {
    (impact.openQuestions ??= []).push({ messageId: message.id, recipientAgentId: message.recipientAgentId! });
  }
}
