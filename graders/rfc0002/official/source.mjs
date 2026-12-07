import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, stat, symlink } from 'node:fs/promises';
import { isAbsolute, relative, resolve, dirname, join, sep } from 'node:path';
import { promisify, TextDecoder } from 'node:util';

const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', {fatal: true});
const gitArgs = ['--no-replace-objects', '-c', 'core.fsmonitor=false'];
function git(root, args, options = {}) {
  return exec('git', [...gitArgs, ...args], {cwd: root, ...options});
}

export async function verifyCommit(root, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Supply the full 40-character Git commit SHA');
  const {stdout} = await git(root, ['rev-parse', '--verify', sha + '^{commit}']);
  if (stdout.trim() !== sha) throw new Error('Revision must identify a commit directly');
  return sha;
}

export async function verifyPin(root, sha) {
  await verifyCommit(root, sha);
  const {stdout: head} = await git(root, ['rev-parse', 'HEAD']);
  if (head.trim() !== sha) throw new Error('Verifier checkout does not match the reviewer pin');
  const {stdout: changes} = await git(root, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (changes.length) throw new Error('Official verification requires a clean reviewer checkout');
}

function inside(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

export async function createEvidenceRun(verifierRoot, parent) {
  if (!parent || !isAbsolute(parent)) throw new Error('An absolute reviewer-owned evidence directory is required');
  const root = await realpath(parent);
  if (inside(await realpath(verifierRoot), root)) throw new Error('Store official evidence outside the verifier checkout');
  const info = await stat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('The evidence parent must be a private reviewer-owned directory (mode 0700)');
  }
  const runId = randomUUID();
  const evidenceDir = join(root, runId);
  await mkdir(evidenceDir, {mode: 0o700});
  return {runId, evidenceDir};
}

async function writeBlob(root, oid, destination, mode) {
  const file = await open(destination, 'wx', mode);
  try {
    const child = spawn('git', [...gitArgs, 'cat-file', 'blob', oid], {
      cwd: root, stdio: ['ignore', file.fd, 'inherit'],
    });
    await new Promise((done, fail) => {
      child.once('error', fail);
      child.once('close', code => code === 0 ? done() : fail(new Error('Failed to export Git blob ' + oid)));
    });
  } finally {
    await file.close();
  }
}

// Read raw Git objects from the reviewer's object database. Checkout filters,
// hooks, archive attributes, candidate worktrees and ignored files have no role.
export async function exportCandidate(root, revision, destination) {
  await verifyCommit(root, revision);
  await mkdir(destination, {mode: 0o700});
  const base = await realpath(destination);
  const {stdout} = await git(root, ['ls-tree', '-rz', '--full-tree', revision], {encoding: 'buffer', maxBuffer: 32 * 1024 * 1024});
  const links = [];
  for (const entry of utf8.decode(stdout).split('\0')) {
    if (!entry) continue;
    const match = /^(100644|100755|120000) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error('The candidate tree contains an unsupported entry (including unmaterialized submodules)');
    const [, mode, oid, name] = match;
    const parts = name.split('/');
    if (parts.some(part => ['', '.', '..', '.git'].includes(part.normalize('NFC').toLowerCase())) || name.includes('\\')) {
      throw new Error('Invalid candidate path in Git tree');
    }
    const path = join(base, name);
    await mkdir(dirname(path), {recursive: true});
    if (mode === '120000') {
      const {stdout: content} = await git(root, ['cat-file', 'blob', oid], {encoding: 'buffer'});
      const target = utf8.decode(content);
      if (isAbsolute(target) || !inside(base, resolve(dirname(path), target))) {
        throw new Error('Candidate symlink points outside snapshot: ' + name);
      }
      links.push({path, target});
    } else {
      await writeBlob(root, oid, path, mode === '100755' ? 0o755 : 0o644);
    }
  }
  // Create links last, so they can never redirect writes during extraction.
  for (const {path, target} of links) await symlink(target, path);
  for (const {path} of links) {
    if (!inside(base, await realpath(path))) throw new Error('Candidate symlink resolves outside snapshot');
  }
  return base;
}

export async function validateProbe(candidateDir, name) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || name.split('/').some(part => ['', '..', '.'].includes(part))) {
    throw new Error('Use a candidate-relative executable path for the release setup probe');
  }
  const path = await realpath(resolve(candidateDir, name));
  if (!inside(candidateDir, path) || !(await lstat(path)).isFile()) throw new Error('Invalid candidate setup probe');
  return name;
}
