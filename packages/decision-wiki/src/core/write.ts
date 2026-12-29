import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

// One lock per ledger, independent of the enrollment and session roots.
// Never steal a "stale" writer's lock while it could still be publishing.
// On process death an operator can inspect the ledger and retire the empty
// directory after fencing all writers. Readers continue to use complete files.
const writing = new Set<string>();
export function withLedgerWrite<T>(repo: Repo, fn: () => T): T {
  mkdirSync(repo.decisionsDir, { recursive: true });
  const lock = join(realpathSync(repo.decisionsDir), '.writer.lock');
  if (writing.has(lock)) return fn();
  const deadline = performance.now() + 5000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (performance.now() > deadline) throw new Error('Ledger writer busy. Check for interrupted writes before retiring .writer.lock.');
      Atomics.wait(signal, 0, 0, 8);
    }
  }
  writing.add(lock);
  try { return fn(); }
  finally {
    writing.delete(lock);
    rmdirSync(lock);
  }
}

// Readers never observe a half record or index. A new ID also cannot replace
// a record created by a writer that does not yet understand the shared lock.
export function publishFile(path: string, text: string, create = false) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, text, { flag: 'wx', flush: true });
  try {
    if (create) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* renamed */ }
  }
}
