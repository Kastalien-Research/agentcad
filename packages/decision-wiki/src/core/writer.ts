// Lock the wiki itself, independently of any Hub enrollment. The kernel
// releases the SQLite reservation on process exit. Nesting is synchronous.
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

const held = new Set<string>();

export function withWriter<T>(repo: Repo, action: () => T): T {
  const path = join(repo.stateDir, 'writer.sqlite');
  if (held.has(path)) return action();
  mkdirSync(repo.stateDir, { recursive: true });
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unexpected wiki lock path');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    held.add(path);
    return action();
  } finally {
    held.delete(path);
    db.close();
  }
}

// Publish a complete inode. In particular a concurrent reader can never
// observe D-0002.md with a missing suffix; no overwrite on append.
export function publishFile(path: string, text: string, appendOnly = false) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, text, { flag: 'wx', flush: true });
  if (appendOnly) {
    try { linkSync(temp, path); } finally { unlinkSync(temp); }
  } else {
    renameSync(temp, path);
  }
}
