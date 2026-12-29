import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

// Both CLIs and the plugin serialize on the actual ledger, regardless of project
// enrollment, worktree or private state path. Never break a potentially live lock.
// After an unclean exit an operator can inspect the ledger before removing it.
export function withWriter<T>(repo: Repo, operation: () => T): T {
  mkdirSync(repo.decisionsDir, { recursive: true });
  const lock = join(repo.decisionsDir, '.decision-write');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('Decision writer busy. Check for an interrupted write.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return operation(); } finally { rmdirSync(lock); }
}

// A reader can only see complete files. Hard linking gives appends
// exclusive-create semantics even in the presence of an older writer.
export function atomicWrite(file: string, data: string, append = false) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, data, { flag: 'wx', flush: true });
  try {
    if (append) linkSync(tmp, file);
    else renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}
