import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

// Both distributions use the project's configured state directory. Unlike
// a lock based on mtime, this cannot time out and steal a live writer's lease.
// Loading SQLite lazily keeps discovery, reads and hooks side-effect free.
const held = new WeakSet<Repo>();
export function withLedgerWrite<T>(repo: Repo, fn: () => T): T {
  if (held.has(repo)) return fn();
  mkdirSync(repo.stateDir, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!;
  const lock = new DatabaseSync(join(repo.stateDir, 'writer.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    held.add(repo);
    return fn();
  } finally {
    held.delete(repo);
    lock.close();
  }
}

// Readers see a complete old or new file. A hard link supplies exclusive
// creation for immutable decisions, even in the presence of an older writer.
export function publishFile(path: string, text: string, exclusive = false): void {
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, text, { flag: 'wx', flush: true });
  try {
    if (exclusive) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed */ }
  }
}
