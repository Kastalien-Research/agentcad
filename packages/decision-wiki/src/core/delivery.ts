// An edit request can race its siblings. Only the host's next model boundary
// can advance delivery. In particular, printing a denial never grants a retry.
import { createHash } from 'node:crypto';
import type { Ledger } from './ledger.ts';
import type { Delivery, SessionState } from './state.ts';

export interface Call {
  agent: string;
  callId: string;
  /** Codex supplies a turn id and uses unlimited additionalContext. */
  turnId?: string;
}

export function deny(reason: string, additionalContext?: string) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
      ...(additionalContext === undefined ? {} : { additionalContext }),
    },
  };
}

export function moduleKey(agent: string, name: string): string {
  return agent ? `${agent}/${name}` : name;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Claude Code 2.1.358 cuts a single denial at 50,000 UTF-16 units. Leave
// room for the host wrapper. A large context continues across as many denied
// attempts as necessary. Never discard a suffix or bisect a surrogate pair.
const CLAUDE_FRAME = 48_000;
function frameEnd(text: string, start: number): number {
  const end = start + CLAUDE_FRAME;
  if (end >= text.length) return text.length;
  const newline = text.lastIndexOf('\n', end - 1);
  if (newline > start + CLAUDE_FRAME / 2) return newline + 1;
  return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}

export function version(ledger: Ledger, module: string) {
  const records = ledger.records.filter(r => !ledger.supersededBy.has(r.id)
    && (r.modules.includes(module) || r.modules.includes('*')));
  return digest(JSON.stringify(records.map(r => r.raw)));
}

export function deliver(state: SessionState, call: Call, modules: string[], context: string, ledger: Ledger,
  positions?: Record<string, number>) {
  const { agent, callId, turnId } = call;
  const contextHash = positions ? digest(JSON.stringify([context, positions])) : digest(context);
  let delivery = state.deliveries.find(d => d.agent === agent && d.contextHash === contextHash);
  if (!delivery) {
    const versions = Object.fromEntries(modules.map(m => [m, version(ledger, m)]));
    delivery = { agent, modules, contextHash, versions, offset: 0, positions };
    // A changed delivery replaces any overlapping in-flight frame. A late
    // echo from the superseded frame must not release the newer hold.
    if (positions) state.deliveries = state.deliveries.filter(d =>
      d.agent !== agent || !d.modules.some(m => modules.includes(m)));
    state.deliveries.push(delivery);
  }
  if (delivery.pending && delivery.pending.turnId === turnId) {
    return deny('Decision context for this change is still being delivered. Retry after reviewing it.');
  }
  const start = delivery.offset;
  const end = turnId ? context.length : frameEnd(context, start);
  const final = end === context.length;
  const chunk = context.slice(start, end);
  const instruction = final ? 'Review the decisions before editing.' : 'More decision context follows. Retry to receive the rest.';
  const payload = start || !final
    ? `${instruction}\n[decision-wiki ${start}:${end}/${context.length}]\n${chunk}`
    : chunk;
  delivery.pending = { callId, turnId, length: chunk.length, hash: digest(chunk), end, final };
  if (turnId) return deny('Review the supplied decisions before retrying the change.', payload);
  return deny(payload);
}

function advance(state: SessionState, delivery: Delivery) {
  const frame = delivery.pending!;
  delivery.offset = frame.end;
  delete delivery.pending;
  if (!frame.final) return;
  for (const module of delivery.modules) {
    const key = moduleKey(delivery.agent, module);
    if (!state.surfaced.includes(key)) state.surfaced.push(key);
    state.awaitingChange[key] = delivery.versions[module];
    if (delivery.positions) {
      (state.positions ??= {})[key] = Math.max(state.positions?.[key] ?? 0, delivery.positions[module] ?? 0);
      (state.revisions ??= {})[key] = delivery.versions[module];
    }
  }
  state.deliveries = state.deliveries.filter(d => d !== delivery);
}

export interface ToolResult {
  tool_use_id: string;
  tool_response: unknown;
}

/** Claude reports the actual model-facing result, including any host-side shortening. */
export function postToolBatch(state: SessionState, agent: string, calls: ToolResult[]): void {
  for (const delivery of state.deliveries) {
    const frame = delivery.pending;
    if (!frame || frame.turnId || delivery.agent !== agent) continue;
    const call = calls.find(c => c.tool_use_id === frame.callId);
    if (!call) continue;
    const response = call.tool_response;
    const content = Array.isArray(response)
      ? response.filter(b => b?.type === 'text').map(b => b.text).join('')
      : response;
    // The host prepends a tool label. Its wording is irrelevant.
    if (typeof content === 'string' && digest(content.slice(-frame.length)) === frame.hash) {
      advance(state, delivery);
    } else {
      // Missing or altered results must be sent again in full.
      delete delivery.pending;
    }
  }
}

/** Codex queues unlimited additionalContext before PreModelRequest. */
export function preModelRequest(state: SessionState, agent: string, turnId: string): void {
  for (const delivery of state.deliveries) {
    if (delivery.agent === agent && delivery.pending?.turnId === turnId) advance(state, delivery);
  }
}
