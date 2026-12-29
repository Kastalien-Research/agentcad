import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Repo } from './config.ts';

const writing = new WeakSet<Repo>();
const pause = new Int32Array(new SharedArrayBuffer(4));

// Ownership is encoded in a unique filename, never just a PID or a timestamp.
// Two reclaimers can observe the same dead process. Only the one that still
// finds that exact name can remove it. rmdir cannot remove a new non-empty lock.
function release(dir: string, owner: string): void {
  try {
    unlinkSync(join(dir, owner));
    rmdirSync(dir);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

function recoverDeadWriter(dir: string): void {
  let entries: string[];
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid Decision Wiki writer lock');
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (entries.length !== 1) return;
  const match = /^([1-9]\d{0,8})\.[0-9a-f-]{36}$/.exec(entries[0]);
  if (!match) return;
  try {
    process.kill(Number(match[1]), 0); // Liveness probe only. Never signal or evict a slow writer.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') release(dir, entries[0]);
  }
}

function acquire(repo: Repo): () => void {
  mkdirSync(repo.decisionsDir, { recursive: true });
  const dir = join(repo.decisionsDir, '.decision-wiki.writer');
  const owner = process.pid + '.' + randomUUID();
  const staging = dir + '.' + owner + '.tmp';
  // A directory rename cannot replace a non-empty directory. Prepare the
  // owner marker first so competing writers never see a half-acquired lock.
  mkdirSync(staging, { mode: 0o700 });
  try {
    writeFileSync(join(staging, owner), '', { flag: 'wx' });
    const deadline = performance.now() + 5000;
    for (;;) {
      try {
        renameSync(staging, dir);
        return () => release(dir, owner);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      recoverDeadWriter(dir);
      if (performance.now() >= deadline) throw new Error('Timed out waiting for the Decision Wiki writer');
      Atomics.wait(pause, 0, 0, 5);
    }
  } catch (error) {
    release(staging, owner);
    throw error;
  }
}

/**
 * Both integrations lock the actual ledger directory, including when
 * a linked worktree borrows the main checkout's ignored wiki.
 * Keep this section synchronous, including nested append and generation.
 */
export function withLedgerWrite<T>(repo: Repo, action: () => T): T {
  if (writing.has(repo)) return action();
  const unlock = acquire(repo);
  try {
    writing.add(repo);
    return action();
  } finally {
    writing.delete(repo);
    unlock();
  }
}

/**
 * Publish a complete file in one directory operation. Hard-link creation
 * refuses an existing decision even if an older external writer races us.
 * Only projections may replace an existing file. Hidden staging names are
 * outside both the record and module page filename patterns.
 */
export function publishFile(path: string, text: string, mode: 'append' | 'replace'): void {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (prior && !prior.isFile()) throw new Error('Invalid Decision Wiki output path');
  const temp = join(dirname(path), '.decision-wiki-' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx', prior ? prior.mode & 0o777 : 0o666);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mode === 'append') linkSync(temp, path);
    else {
      renameSync(temp, path);
      renamed = true;
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch { /* A staging name is never a record. */ }
    }
  }
}
