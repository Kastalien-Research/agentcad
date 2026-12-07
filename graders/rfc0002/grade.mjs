#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { runRelease } from './release.mjs';
import { runCommand, startFilesystem, startStack } from './runtime.mjs';

const exec = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values: options } = parseArgs({ options: {
  live: { type: 'string' }, gap: { type: 'string' }, partial: { type: 'string' }, 'setup-probe': { type: 'string' },
  'evidence-dir': { type: 'string' }, 'mcp-path': { type: 'string', default: '/mcp' },
  help: { type: 'boolean', default: false },
} });
if (options.help) {
  console.log('node graders/rfc0002/grade.mjs [--gap A3.json] [--partial A4.json] [--live A5.json] [--setup-probe executable] [--mcp-path /mcp] [--evidence-dir parent-directory]');
  process.exit(0);
}
if (!/^\/(?![\/\\])/.test(options['mcp-path']) || options['mcp-path'].includes('\\')) {
  throw new Error('--mcp-path must be a path on the disposable Hub');
}

const runId = randomUUID();
const evidenceDir = join(resolve(options['evidence-dir'] ?? join(repoRoot, '.tmp-hubdata', 'rfc0002')), runId);
mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
const revision = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
const ctx = { repoRoot, evidenceDir, runId, revision, mcpPath: options['mcp-path'] };
if (options['setup-probe']) {
  const path = resolve(options['setup-probe']);
  ctx.runSetupProbe = async ({ hubUrl, mcpUrl, runId: setupRunId }) => {
    const env = { ...process.env, RFC0002_HUB_URL: hubUrl, RFC0002_MCP_URL: mcpUrl, RFC0002_RUN_ID: setupRunId };
    let output;
    try {
      const { stdout, stderr } = await exec(path, [], { cwd: repoRoot, env, timeout: 120000, maxBuffer: 2 ** 20 });
      output = { exitCode: 0, signal: null, stdout, stderr };
    } catch (err) {
      if (!Number.isInteger(err.code) || err.signal) throw err;
      output = { exitCode: err.code, signal: null, stdout: err.stdout, stderr: err.stderr };
    }
    ctx.record('candidate setup', { hubUrl, setupRunId, ...output });
    return output;
  };
}

async function implementationRevision() {
  const git = args => exec('git', args, { cwd: repoRoot });
  const { stdout } = await git(['rev-parse', '--verify', 'HEAD']);
  const revision = stdout.trim();
  const { stdout: dirty } = await git(['status', '--porcelain=v1', '--untracked-files=all', '--', '.',
    ':(exclude)graders/rfc0002/**', ':(exclude)docs/**']);
  if (dirty.trim()) throw new Error('The implementation checkout differs from ' + revision + '\n' + dirty);
  return revision;
}
const report = await runRelease(ctx, {
  checkRevision: implementationRevision,
  build: () => runCommand('pnpm', ['build'], repoRoot, join(evidenceDir, 'build.log'), 600000),
  normalTests: () => runCommand('pnpm', ['test'], repoRoot, join(evidenceDir, 'normalTests.log'), 600000),
  startFilesystem, startStack,
  capture: kind => options[kind] ? readFileSync(resolve(options[kind])) : undefined,
});
process.exitCode = report.release === 'pass' ? 0 : 1;
