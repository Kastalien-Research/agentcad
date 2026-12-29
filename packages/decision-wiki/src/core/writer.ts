import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

// Both distributions derive the same mutex from the configured wiki's state
// directory, even from a worktree using the main checkout's ignored ledger.
// SQLite releases its reservation on process death. Never expire a live lock.
export function withWriter<T>(repo: Repo, op: () => T): T {
  mkdirSync(repo.stateDir, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const lock = new DatabaseSync(join(repo.stateDir, '.writer.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    return op();
  } finally {
    lock.close();
  }
}

// A durably staged inode becomes visible in one step. Never replace a decision.
// After a crash, discovery ignores temporary files. Regenerate any stale pages.
export function publishFile(path: string, text: string, appendOnly = false): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  const mode = lstatSync(path, { throwIfNoEntry: false })?.mode;
  writeFileSync(temp, text, { flag: 'wx', mode, flush: true });
  try {
    if (appendOnly) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    if (appendOnly) unlinkSync(temp);
  }
}
