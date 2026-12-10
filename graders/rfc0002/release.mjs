import { randomUUID } from 'node:crypto';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gradeLive, gradeLiveSetup } from './live.mjs';
import { gradePartialBundle } from './partial.mjs';
import { gradeProjection } from './projection.mjs';
import { gradeGapCapture, gradeRecovery } from './recovery.mjs';
import { gradeFilesystem, gradeReadiness, gradeSetup } from './setup.mjs';
import { checkFreshRuns, gateVerdicts, releasePassed } from './verdict.mjs';

// Both entry points use the same assertions. The caller owns the environment
// in which candidate commands run and the source of the original captures.
export async function runRelease(ctx, { build, normalTests, checkRevision, startFilesystem, startStack, capture }) {
  const { evidenceDir, runId, revision, verifierRevision } = ctx;
  const checks = {};
  let finalized = false;
  let currentStep;
  ctx.record = (label, data) => {
    currentStep = label;
    appendFileSync(join(evidenceDir, 'trace.ndjson'), JSON.stringify({ label, data }) + '\n', { mode: 0o600 });
  };

  function report() {
    return { revision, ...(verifierRevision ? { verifierRevision } : {}), runId, evidenceDir, checks,
      gates: gateVerdicts(checks), release: finalized && releasePassed(checks) ? 'pass' : 'unverified' };
  }

  function writeReport() {
    // Readers can inspect a running verifier. Publish only a complete snapshot.
    const temporary = join(evidenceDir, 'report.json.tmp');
    writeFileSync(temporary, JSON.stringify(report(), null, 2) + '\n', { mode: 0o600 });
    renameSync(temporary, join(evidenceDir, 'report.json'));
  }

  function result(name, status, detail = {}) {
    checks[name] = { ...detail, status };
    writeReport();
    console.log(name.padEnd(14), status, detail.reason?.split('\n')[0] ?? '');
  }

  async function check(name, action, failure = 'fail') {
    currentStep = name;
    let value;
    try {
      value = await action();
    } catch (error) {
      result(name, error?.unverified ? 'blocked' : failure, { reason: String(error?.message ?? error), lastStep: currentStep });
      return;
    }
    result(name, 'pass');
    return value;
  }

  async function command(name, execute) {
    const logPath = join(evidenceDir, name + '.log');
    let observed;
    try {
      observed = await execute();
    } catch (error) {
      result(name, 'blocked', { reason: String(error?.message ?? error), logPath });
      return;
    }
    const passed = observed.exitCode === 0 && !observed.signal;
    result(name, passed ? 'pass' : 'fail', { ...observed, ...(passed ? {} : { reason: 'see ' + (observed.logPath ?? logPath) }) });
  }

  async function captureBundle(kind, checkNames, missingReason) {
    if (verifierRevision && !stopStack) {
      for (const name of checkNames) result(name, capture ? 'blocked' : 'unrun',
        { reason: capture ? 'capture requires the reviewer-controlled stack' : missingReason });
      return;
    }
    let original;
    try {
      original = await capture?.(kind, ctx);
    } catch (error) {
      for (const name of checkNames) result(name, 'blocked', { reason: String(error?.message ?? error), lastStep: 'collect ' + kind });
      return;
    }
    if (original == null) {
      for (const name of checkNames) result(name, 'unrun', { reason: missingReason });
      return;
    }
    try {
      if (!(original instanceof Uint8Array)) throw new Error('Expected original capture bytes for ' + kind);
      writeFileSync(join(evidenceDir, kind + '.json'), original, { mode: 0o600 });
      return { value: JSON.parse(Buffer.from(original).toString('utf8')) };
    } catch (error) {
      for (const name of checkNames) result(name, 'fail', { reason: String(error.message), lastStep: 'read ' + kind });
    }
  }

  async function gradeCaptures() {
    const gapBundle = await captureBundle('gap', ['gapRecipient'], 'missing recipient reconciliation evidence');
    const gap = gapBundle && await check('gapRecipient', () => gradeGapCapture(gapBundle.value, revision));
    const partialBundle = await captureBundle('partial', ['partial'], 'missing interrupted-recipient evidence');
    const partial = partialBundle && await check('partial', () => gradePartialBundle(partialBundle.value, revision));
    const liveBundle = await captureBundle('live', ['liveSetup', 'live'], 'missing live MCPJam handoff evidence');
    let live;
    if (liveBundle) {
      await check('liveSetup', () => gradeLiveSetup(liveBundle.value, revision));
      live = await check('live', () => gradeLive(liveBundle.value, revision));
    }
    if (gap && partial && live) await check('freshRuns', () => checkFreshRuns(partial, live, gap));
    else result('freshRuns', 'unrun', { reason: 'requires verified A3, A4 and A5 captures' });
  }

  async function verifyRevision() {
    if (await checkRevision() !== revision) throw new Error('implementation revision changed during grading');
  }

  console.log('RFC 0002 evidence', evidenceDir);
  await check('revision', verifyRevision, 'blocked');
  await command('build', build);
  await command('normalTests', normalTests);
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
        result(name, 'unrun', { reason: 'missing setup probe for the release setup procedure' });
      } else if (!stopStack || (name === 'readiness' && !stopFilesystem)) {
        result(name, 'blocked', { reason: 'required disposable Hub or cell is unavailable' });
      } else {
        const gateRunId = randomUUID();
        ctx.record('gate run', { check: name, runId: gateRunId });
        await check(name, () => grader({ ...ctx, runId: gateRunId }));
      }
    }
    await gradeCaptures();
  } finally {
    if (stopStack) await check('stackTeardown', stopStack, 'blocked');
    if (stopFilesystem) await check('filesystemTeardown', stopFilesystem, 'blocked');
  }
  if (checks.revision.status === 'pass') await check('revision', verifyRevision, 'blocked');
  finalized = true;
  writeReport();
  const final = report();
  for (const [id, gate] of Object.entries(final.gates)) console.log(id, gate.verdict);
  console.log('RFC 0002 release', final.release.toUpperCase(), join(evidenceDir, 'report.json'));
  return final;
}
