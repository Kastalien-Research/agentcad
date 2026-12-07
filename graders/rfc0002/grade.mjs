#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { gradeLive, gradeLiveSetup } from './live.mjs';
import { gradePartial } from './partial.mjs';
import { gradeProjection } from './projection.mjs';
import { gradeGapCapture, gradeRecovery } from './recovery.mjs';
import { gradeFilesystem, gradeReadiness, gradeSetup } from './setup.mjs';
import { runCommand, startFilesystem, startStack } from './runtime.mjs';
import { checkFreshRuns, gateVerdicts, releasePassed } from './verdict.mjs';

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
const checks = {};
let currentStep;
const ctx = { repoRoot, evidenceDir, runId, mcpPath: options['mcp-path'], record(label, data) {
  currentStep = label;
  appendFileSync(join(evidenceDir, 'trace.ndjson'), JSON.stringify({ label, data }) + '\n', { mode: 0o600 });
} };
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

function outputReport() {
  const report = { revision: ctx.revision ?? null, runId, evidenceDir, checks,
    gates: gateVerdicts(checks), release: releasePassed(checks) ? 'pass' : 'unverified' };
  writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
function result(name, status, detail = {}) {
  checks[name] = { status, ...detail };
  outputReport();
  console.log(name.padEnd(14), status, detail.reason?.split('\n')[0] ?? '');
}
async function check(name, action, failure = 'fail') {
  currentStep = name;
  try {
    const value = await action();
    result(name, 'pass');
    return value;
  } catch (error) {
    result(name, error?.unverified ? 'blocked' : failure, { reason: String(error.message ?? error), lastStep: currentStep });
    return undefined;
  }
}
async function command(name, args) {
  const log = join(evidenceDir, name + '.log');
  try {
    const observed = await runCommand('pnpm', args, repoRoot, log, 600000);
    result(name, observed.exitCode === 0 ? 'pass' : 'fail',
      { ...observed, ...(observed.exitCode === 0 ? {} : { reason: 'see ' + log }) });
  } catch (error) { result(name, 'blocked', { reason: error.message, logPath: log }); }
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
function readCapture(flag) {
  const path = resolve(options[flag]);
  const data = readFileSync(path);
  // Retain the exact inputs which produced the verdict. Only supply sanitized logs.
  writeFileSync(join(evidenceDir, flag + '.json'), data, { mode: 0o600 });
  return JSON.parse(data);
}

console.log('RFC 0002 evidence', evidenceDir);
ctx.revision = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
await check('revision', implementationRevision, 'blocked');
let gap;
if (options.gap) {
  gap = await check('gapRecipient', () => gradeGapCapture(readCapture('gap'), ctx.revision));
} else result('gapRecipient', 'unrun', { reason: 'missing --gap recipient reconciliation evidence' });
let partial;
let live;
if (options.partial) {
  partial = await check('partial', () => {
    ctx.partialBundle = readCapture('partial');
    return gradePartial(ctx);
  });
} else result('partial', 'unrun', { reason: 'missing --partial interrupted-recipient evidence' });
if (options.live) {
  let liveBundle;
  await check('liveSetup', () => {
    liveBundle = readCapture('live');
    return gradeLiveSetup(liveBundle, ctx.revision);
  });
  live = await check('live', () => gradeLive(liveBundle, ctx.revision));
} else {
  result('liveSetup', 'unrun', { reason: 'missing pinned-client setup capture in --live' });
  result('live', 'unrun', { reason: 'missing --live MCPJam handoff evidence' });
}
if (gap && partial && live) await check('freshRuns', () => checkFreshRuns(partial, live, gap));
else result('freshRuns', 'unrun', { reason: 'requires verified A3, A4 and A5 captures' });

await command('build', ['build']);
await command('normalTests', ['test']);
let stopFilesystem;
let stopStack;
try {
  if (checks.build.status === 'pass') {
    stopFilesystem = await check('filesystemBoot', () => startFilesystem(ctx), 'blocked');
    if (stopFilesystem) await check('filesystem', () => gradeFilesystem(ctx));
    stopStack = await check('stack', () => startStack(ctx), 'blocked');
  }
  if (!checks.filesystem) result('filesystem', 'blocked', { reason: 'filesystem Hub did not start' });
  for (const [name, grader] of [
    ['celldSetup', gradeSetup], ['readiness', gradeReadiness],
    ['projection', gradeProjection], ['recovery', gradeRecovery],
  ]) {
    if (name === 'readiness' && !ctx.runSetupProbe) {
      result(name, 'unrun', { reason: 'missing --setup-probe for the release setup procedure' });
    } else if (!stopStack || (name === 'readiness' && !stopFilesystem)) {
      result(name, 'blocked', { reason: 'required disposable Hub or cell is unavailable' });
    } else {
      const gateRunId = randomUUID();
      ctx.record('gate run', { check: name, runId: gateRunId });
      await check(name, () => grader({ ...ctx, runId: gateRunId }));
    }
  }
} finally {
  if (stopStack) await check('stackTeardown', stopStack, 'blocked');
  if (stopFilesystem) await check('filesystemTeardown', stopFilesystem, 'blocked');
}
if (checks.revision.status === 'pass') await check('revision', async () => {
  if (await implementationRevision() !== ctx.revision) throw new Error('implementation revision changed during grading');
}, 'blocked');
const passed = releasePassed(checks);
for (const [id, gate] of Object.entries(gateVerdicts(checks))) console.log(id, gate.verdict);
console.log('RFC 0002 release', passed ? 'PASS' : 'UNVERIFIED', join(evidenceDir, 'report.json'));
process.exitCode = passed ? 0 : 1;
