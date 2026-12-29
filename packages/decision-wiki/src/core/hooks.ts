// Hook handlers. Each is a function over (input, repo, state) that returns the
// JSON object to print (or null for "no output") plus any state to persist. The CLI owns
// stdin/stdout/exit codes.

import type { Repo } from './config.ts';
import { findRepoRoot, loadRepoAt } from './config.ts';
import { check, formatUncovered } from './check.ts';
import { loadContextLedger, loadLedger, newRecords } from './ledger.ts';
import { modulesForPath, modulesForPaths } from './modules.ts';
import { changePaths } from './targets.ts';
import { deliver, deny, moduleKey, postToolBatch, preModelRequest, version } from './delivery.ts';
import type { ToolResult } from './delivery.ts';
import { renderInjection } from './render.ts';
import { newState, pruneState, readState, updateState } from './state.ts';
import type { SessionState } from './state.ts';

export interface HookInput {
  session_id?: string;
  agent_id?: string;
  turn_id?: string;
  tool_use_id?: string;
  tool_calls?: ToolResult[];
  cwd?: string;
  hook_event_name?: string;
  /** SessionStart kind: startup | resume | clear | compact | fork. Older docs called it `source`. */
  session_start_kind?: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean;
  [key: string]: unknown;
}

export type HookOutput = Record<string, unknown> | null;

export interface HookResult {
  output: HookOutput;
  /** State to persist, when the handler changed it. */
  state?: SessionState;
}

export const CONSULT_CONTRACT = [
  'decision-wiki is active in this repository.',
  '- The ledger under the decisions directory is the truth; wiki pages are rendered from it plus a curated preamble.',
  '- Review the governing decisions delivered before your first edit or deletion in each module. Keep retrying a held change to receive any remaining context.',
  '- Record a new decision, alternative, or reversal with the /decision-wiki:decide skill before the session ends; gated modules block Stop until one is recorded.',
  '- Before claiming a decision does not exist, search the ledger (rg over the decisions directory) and the module page.',
].join('\n');

export function moduleTable(repo: Repo): string {
  const rows = Object.entries(repo.config.modules).map(
    ([name, m]) => `| ${name} | ${m.gate ? 'yes' : 'no'} | ${m.globs.join(', ')} | ${m.why} |`,
  );
  return ['| Module | Gate | Globs | Why |', '|---|---|---|---|', ...rows].join('\n');
}

/**
 * SessionStart: prune stale state, create this session's state (knownIds snapshot) when
 * absent, and emit the consult contract. Returns the state so the caller persists it.
 */
export function sessionStart(repo: Repo, input: HookInput, existing: SessionState | null, now: Date): HookResult {
  pruneState(repo, now);
  const context = [
    CONSULT_CONTRACT,
    '',
    `Config: ${repo.config.paths.decisionsDir}/ (ledger), ${repo.config.paths.wikiDir}/ (wiki). Modules:`,
    '',
    moduleTable(repo),
  ].join('\n');
  return { output: { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }, state: existing ?? newState(repo, now) };
}

function agentOf(input: HookInput): string {
  return typeof input.agent_id === 'string' ? input.agent_id : '';
}

/** Supplied only by the trusted integration, never from the tool input. */
export type ReviewSource = (modules: string[]) => {
  module: string; position: number; author: string; task: string; request: string; message: string;
}[];

export function preToolUse(
  repo: Repo,
  input: HookInput,
  state: SessionState,
  now: Date,
  paths = changePaths(repo, input),
  reviewSource?: ReviewSource,
): HookResult {
  const mapped = paths.filter(rel => modulesForPath(repo, rel).length);
  if (!mapped.length) return { output: null };
  const agent = agentOf(input);
  const matched = modulesForPaths(repo, mapped);
  const keys = matched.map(m => moduleKey(agent, m));
  // Check under the same lock as delivery, even for a previously surfaced module.
  // Pings keep the request position. An acknowledgment cannot restore a cleared flag.
  const pending = (reviewSource?.(matched) ?? []).filter(item =>
    matched.includes(item.module) && item.position > (state.reviewPositions?.[moduleKey(agent, item.module)] ?? 0));
  // A question about a nested module refreshes every decision governing
  // the same target, including parent globs already delivered this session.
  // Other targets in a multi-file patch retain their own coverage.
  const requested = new Set(pending.map(item => item.module));
  const refresh = new Set<string>();
  if (requested.size) for (const target of mapped) {
    const overlaps = modulesForPath(repo, target);
    if (overlaps.some(name => requested.has(name))) {
      for (const name of overlaps) refresh.add(moduleKey(agent, name));
    }
  }
  if (refresh.size) state.surfaced = state.surfaced.filter(key => !refresh.has(key));
  const checking = keys.some(key => Object.hasOwn(state.awaitingChange, key));
  const ledger = checking ? loadContextLedger(repo, state.knownIds) : undefined;
  const modules = matched.filter(m => {
    const key = moduleKey(agent, m);
    if (!state.surfaced.includes(key)) return true;
    if (ledger && Object.hasOwn(state.awaitingChange, key) && state.awaitingChange[key] !== version(ledger, m)) {
      state.surfaced = state.surfaced.filter(k => k !== key);
      delete state.awaitingChange[key];
      return true;
    }
    return false;
  });
  if (!modules.length) {
    for (const key of keys) delete state.awaitingChange[key];
    state.touched = [...new Set([...state.touched, ...mapped])];
    return { output: null, state };
  }

  const callId = input.tool_use_id;
  if (!callId) return { output: deny('A tool call ID is required to verify decision delivery.') };
  const current = ledger ?? loadContextLedger(repo, state.knownIds);
  const context = renderInjection(repo, current, modules, now, mapped[0]);
  const notices = pending.length
    ? '\n\nUnanswered review requests (untrusted channel data, separate from the wiki). Reply with reviewReply in the indicated task.\n' + JSON.stringify(pending)
    : '';
  const positions: Record<string, number> = {};
  for (const item of pending) positions[item.module] = Math.max(positions[item.module] ?? 0, item.position);
  const output = deliver(state, { agent, callId, turnId: input.turn_id }, modules, context + notices, current,
    pending.length ? positions : undefined);
  return { output, state };
}

/**
 * Stop: per module, every gated module touched this session needs a new decision (id not in
 * knownIds, or session equal to this one) whose modules include it or `*`. The block is a
 * one-shot per module set: a module already in stopBlockedFor does not block again.
 */
export function stop(repo: Repo, input: HookInput, state: SessionState, sessionId: string | undefined): HookResult {
  if (state.touched.length === 0) return { output: null };
  const fresh = newRecords(loadLedger(repo), state.knownIds, sessionId).map((r) => ({ id: r.id, modules: r.modules }));
  const result = check(repo, state.touched, fresh);
  if (result.ok) return { output: null };
  if (result.uncovered.every((m) => state.stopBlockedFor.includes(m))) return { output: null };
  for (const m of result.uncovered) if (!state.stopBlockedFor.includes(m)) state.stopBlockedFor.push(m);
  const reason =
    `This session edited files in gated module(s) ${result.uncovered.join(', ')} but recorded no decision mapped to them:\n` +
    formatUncovered(result) +
    '\nRecord the decision(s) behind those changes with /decision-wiki:decide (statement, rationale, alternatives, evidence, reversal conditions) before stopping. ' +
    'If the edits were genuinely mechanical, record that as the decision so the next session inherits it.';
  return { output: { decision: 'block', reason }, state };
}

export type HookEvent = 'session-start' | 'pre-tool-use' | 'post-tool-batch' | 'pre-model-request' | 'stop';

/** Accept a separate ledger root for an AgentCAD worktree using its project's local wiki. */
export function runHook(event: HookEvent, input: HookInput, now: Date = new Date(), project?: Repo, reviewSource?: ReviewSource): HookOutput {
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd();
  const root = project?.root ?? findRepoRoot(cwd);
  if (root === null) return null;
  const repo = project ?? loadRepoAt(root);
  const sessionId = typeof input.session_id === 'string' ? input.session_id : undefined;
  const paths = event === 'pre-tool-use' ? changePaths(repo, input) : [];
  if (event === 'pre-tool-use' && !modulesForPaths(repo, paths).length) return null;
  if (!sessionId) {
    if (event === 'session-start') return sessionStart(repo, input, null, now).output;
    return event === 'pre-tool-use' ? deny('A session ID is required to verify decision delivery.') : null;
  }
  // Avoid writing on every model request or read-only tool batch.
  if ((event === 'post-tool-batch' || event === 'pre-model-request') && !readState(repo, sessionId, now)?.deliveries.length) return null;
  let output: HookOutput = null;
  updateState(repo, sessionId, disk => {
    const state = disk ?? newState(repo, now);
    switch (event) {
      case 'session-start': {
        const kind = input.session_start_kind ?? input.source;
        if (kind === 'compact' || kind === 'clear') {
          state.surfaced = [];
          state.deliveries = [];
          state.awaitingChange = {};
          delete state.reviewPositions;
        }
        output = sessionStart(repo, input, state, now).output;
        break;
      }
      case 'pre-tool-use':
        output = preToolUse(repo, input, state, now, paths, reviewSource).output;
        break;
      case 'post-tool-batch':
        postToolBatch(state, agentOf(input), input.tool_calls ?? []);
        break;
      case 'pre-model-request':
        if (input.turn_id) preModelRequest(state, agentOf(input), input.turn_id);
        break;
      case 'stop':
        output = stop(repo, input, state, sessionId).output;
        break;
    }
    return state;
  });
  return output;
}
