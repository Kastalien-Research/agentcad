import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync,
  rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Repo } from './config.ts';

// The CLI and the plugin share the actual ledger even when their working
// directories and enrollment files differ. Only local writers in one PID
// namespace are supported. Never steal a lock based on its age.
const locked = new WeakSet<Repo>();
const wait = new Int32Array(new SharedArrayBuffer(4));

function release(path: string, owner: string) {
  try {
    unlinkSync(join(path, owner));
    rmdirSync(path);
  } catch (error) {
    // Another waiter may already have retired this dead owner or atomically
    // replaced the empty directory. Never remove another owner's marker.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

function retryAfterExit(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) throw new Error('Invalid Decision Wiki writer lock');
  let entries;
  try { entries = readdirSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const match = entries.length === 1 && /^([1-9]\d{0,8})-[a-f0-9-]{36}$/.exec(entries[0]);
  if (!match) return;
  try { process.kill(Number(match[1]), 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') release(path, entries[0]);
  }
}

export function withLedgerWrite<T>(repo: Repo, write: () => T): T {
  if (locked.has(repo)) return write();
  mkdirSync(repo.decisionsDir, { recursive: true });
  const path = join(repo.decisionsDir, '.wiki-writer.lock');
  const owner = process.pid + '-' + randomUUID();
  const pending = path + '-' + owner;
  const deadline = performance.now() + 5000;
  mkdirSync(pending);
  try {
    writeFileSync(join(pending, owner), '', { flag: 'wx' });
    for (;;) {
      // A directory rename cannot replace a nonempty directory. Publish the
      // owner marker with the lock, without a window of anonymous ownership.
      try { renameSync(pending, path); break; }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (performance.now() > deadline) throw new Error('Timed out waiting for the Decision Wiki writer');
        retryAfterExit(path);
        Atomics.wait(wait, 0, 0, 5);
      }
    }
  } catch (error) {
    rmSync(pending, { recursive: true, force: true });
    throw error;
  }
  locked.add(repo);
  try {
    return write();
  } finally {
    locked.delete(repo);
    release(path, owner);
  }
}

// Prepare and close the entire file out of the reader's namespace. A hard
// link publishes an immutable decision only if its final name is still free.
// Replaceable projections use same-directory atomic rename instead.
export function publishFile(path: string, body: string, mode: 'append' | 'replace'): void {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old && !old.isFile()) throw new Error('Invalid wiki file type');
  const temporary = join(dirname(path), '.wiki-' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', old ? old.mode & 0o777 : 0o666);
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mode === 'append') linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
