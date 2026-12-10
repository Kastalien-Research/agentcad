import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRelease } from './release.mjs';

async function context(t) {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'rfc0002-release-'));
  t.after(() => rm(evidenceDir, { recursive: true, force: true }));
  return { evidenceDir, runId: 'test-run', revision: '1'.repeat(40), verifierRevision: '2'.repeat(40), mcpPath: '/mcp' };
}

test('official result records both revisions and cannot pass with missing build or live evidence', async t => {
  const ctx = await context(t);
  let revisionChecks = 0;
  const report = await runRelease(ctx, {
    checkRevision: () => ++revisionChecks === 1 ? ctx.revision : '3'.repeat(40),
    build: () => ({ exitCode: 1, status: 'pass' }),
    normalTests: () => ({ exitCode: 0 }),
  });
  assert.equal(report.checks.build.status, 'fail');
  assert.equal(report.checks.revision.status, 'blocked');
  assert.equal(report.gates.A1.verdict, 'fail');
  assert.equal(report.gates.A4.verdict, 'unrun');
  assert.equal(report.gates.A5.verdict, 'unrun');
  assert.equal(report.release, 'unverified');
  assert.equal(report.verifierRevision, ctx.verifierRevision);
  assert.equal(report.revision, ctx.revision);
  assert.deepEqual(JSON.parse(await readFile(join(ctx.evidenceDir, 'report.json'), 'utf8')), report);
});

test('official captures use the running verifier stack and retain exact bytes even when decoding fails', async t => {
  const ctx = await context(t);
  let running = false;
  const requested = [];
  const report = await runRelease(ctx, {
    checkRevision: () => ctx.revision,
    build: () => ({ exitCode: 0 }),
    normalTests: () => ({ exitCode: 0 }),
    startFilesystem: () => { throw new Error('no filesystem service in this test'); },
    startStack: () => {
      running = true;
      return () => { running = false; };
    },
    capture: kind => {
      assert.ok(running);
      requested.push(kind);
      if (kind === 'gap') throw new Error('capture source unavailable');
      return kind === 'live' ? Buffer.from('incomplete\n') : undefined;
    },
  });
  assert.deepEqual(requested, ['gap', 'partial', 'live']);
  assert.equal(running, false);
  assert.equal(report.checks.gapRecipient.status, 'blocked');
  assert.equal(report.checks.partial.status, 'unrun');
  assert.equal(report.checks.liveSetup.status, 'fail');
  assert.equal(report.checks.live.status, 'fail');
  assert.equal(report.release, 'unverified');
  assert.equal(await readFile(join(ctx.evidenceDir, 'live.json'), 'utf8'), 'incomplete\n');
});
