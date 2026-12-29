import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from './config.ts';

/** Both distributions lock the same local file across validation, append, index and page generation.
 * No ledger data is put into the lock. Process exit drops the SQLite reservation. */
export function withLedgerWriter<T>(repo: Repo, write: () => T): T {
  mkdirSync(repo.stateDir, { recursive: true });
  const file = join(repo.stateDir, 'writer.sqlite');
  if (lstatSync(file, {throwIfNoEntry: false})?.isSymbolicLink()) throw new Error('Invalid writer lock');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!;
  const lock = new DatabaseSync(file);
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    return write();
  } finally { lock.close(); }
}
