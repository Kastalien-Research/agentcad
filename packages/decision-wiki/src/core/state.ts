// Per-session state: <stateDir>/<session_id>.json.
//
// The Stop hook decides "new this session" from `knownIds` (the ledger ids snapshotted when
// the state file was created) and the record's `session` field, never from file times.
// Updates read the latest snapshot under a lock directory and publish it
// with a temp-file rename so concurrent hook processes cannot lose each other's updates.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';
import { ledgerIds } from './ledger.ts';

/** Positions are UTF-16 offsets into a complete, reproducible context. Never persist the text. */
export interface Delivery {
  agent: string;
  modules: string[];
  contextHash: string;
  versions: Record<string, string>;
  /** Eligible request positions covered only at the final host boundary. */
  positions?: Record<string, number>;
  offset: number;
  pending?: {
    callId: string;
    turnId?: string;
    length: number;
    hash: string;
    end: number;
    final: boolean;
  };
}

export interface SessionState {
  deliveryVersion: 1;
  deliveries: Delivery[];
  /** Revalidate a just-delivered module before its first allowed mutation. */
  awaitingChange: Record<string, string>;
  positions?: Record<string, number>;
  revisions?: Record<string, string>;
  /** Informational only: when the state file was created (ISO, millisecond precision). */
  startedAt: string;
  /** Ledger ids that existed when the state file was created. Never used for time comparison. */
  knownIds: string[];
  /** Modules whose page has been injected this session. */
  surfaced: string[];
  /** Repo-relative files edited this session (after the first-touch deny). */
  touched: string[];
  /** Gated modules Stop has already blocked for; a module set blocks once. */
  stopBlockedFor: string[];
}

export const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 10_000;

function safeSessionId(sessionId: string): string {
  const id = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  return id === '' ? 'unknown' : id;
}

export function statePath(repo: Repo, sessionId: string): string {
  return join(repo.stateDir, `${safeSessionId(sessionId)}.json`);
}

/** A fresh state whose knownIds snapshot is taken from the ledger directory right now. */
export function newState(repo: Repo, now: Date): SessionState {
  return { deliveryVersion: 1, deliveries: [], awaitingChange: {}, startedAt: now.toISOString(), knownIds: ledgerIds(repo), surfaced: [], touched: [], stopBlockedFor: [] };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

function normalise(raw: Partial<SessionState> & { stopBlocked?: unknown }, now: Date): SessionState {
  return {
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : now.toISOString(),
    knownIds: strings(raw.knownIds),
    // Earlier releases claimed modules before rendering even a partial page.
    deliveryVersion: 1,
    awaitingChange: raw.awaitingChange ?? {},
    positions: raw.positions ?? {},
    revisions: raw.revisions ?? {},
    deliveries: raw.deliveryVersion === 1 && Array.isArray(raw.deliveries) ? raw.deliveries : [],
    surfaced: raw.deliveryVersion === 1 ? strings(raw.surfaced) : [],
    touched: strings(raw.touched),
    stopBlockedFor: strings(raw.stopBlockedFor),
  };
}

/** Read the state file, or null when it is absent or unreadable. */
export function readState(repo: Repo, sessionId: string, now: Date): SessionState | null {
  const p = statePath(repo, sessionId);
  if (!existsSync(p)) return null;
  try {
    return normalise(JSON.parse(readFileSync(p, 'utf8')) as Partial<SessionState>, now);
  } catch {
    return null;
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Acquire a lock directory next to the state file. Returns a release function, or null on timeout. */
function acquireLock(lockDir: string, recoverStale = true): (() => void) | null {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      return () => {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // best effort
        }
      };
    } catch {
      try {
        if (recoverStale && Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // lock vanished between attempts; retry
      }
      if (Date.now() > deadline) return null;
      sleep(5);
    }
  }
}

/** Serialize standalone and MCP writers using the same effective ledger. */
export function withLedgerWrite<T>(repo: Repo, action: () => T): T {
  mkdirSync(repo.decisionsDir, { recursive: true });
  const release = acquireLock(join(repo.decisionsDir, '.writer.lock'), false);
  if (!release) throw new Error('Unable to lock Decision Wiki. Check for an interrupted writer.');
  try { return action(); }
  finally { release(); }
}

/**
 * Read-modify-write under the lock: `fn` receives what is on disk (null when absent) and returns
 * what to publish. The result is written to a temp file in the state dir and renamed over the
 * target. Every mutation of the state file goes through here so concurrent hook processes see
 * each other's writes.
 */
export function updateState(repo: Repo, sessionId: string, fn: (disk: SessionState | null) => SessionState): SessionState {
  mkdirSync(repo.stateDir, { recursive: true });
  const target = statePath(repo, sessionId);
  const release = acquireLock(`${target}.lock`);
  if (!release) throw new Error('unable to lock decision-wiki session state');
  try {
    const next = fn(readState(repo, sessionId, new Date()));
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    renameSync(tmp, target);
    return next;
  } finally {
    release();
  }
}

/** Delete state files older than `maxAgeMs`; returns the number removed. Housekeeping only. */
export function pruneState(repo: Repo, now: Date, maxAgeMs: number = STATE_MAX_AGE_MS): number {
  if (!existsSync(repo.stateDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(repo.stateDir)) {
    if (!name.endsWith('.json')) continue;
    const p = join(repo.stateDir, name);
    try {
      if (now.getTime() - statSync(p).mtimeMs > maxAgeMs) {
        unlinkSync(p);
        removed++;
      }
    } catch {
      // ignore: pruning is best-effort
    }
  }
  return removed;
}
