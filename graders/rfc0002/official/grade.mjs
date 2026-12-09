#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createEvidenceRun, exportCandidate, validateProbe, verifyCommit, verifyPin } from './source.mjs';

const verifierRoot = fileURLToPath(new URL('../../../', import.meta.url));
const {values} = parseArgs({options: {
  verifier: {type: 'string'}, candidate: {type: 'string'}, 'evidence-dir': {type: 'string'},
  'setup-probe': {type: 'string'}, 'mcp-path': {type: 'string', default: '/mcp'},
  observe: {type: 'boolean'}, help: {type: 'boolean'},
}});
if (values.help) {
  console.log('node graders/rfc0002/official/grade.mjs --verifier PINNED_SHA --candidate SUBMITTED_SHA --evidence-dir PRIVATE_DIRECTORY [--setup-probe relative/executable] [--mcp-path /mcp] [--observe]');
  process.exit(0);
}

async function main() {
  await verifyPin(verifierRoot, values.verifier);
  await verifyCommit(verifierRoot, values.candidate);
  const mcpPath = values['mcp-path'];
  if (!mcpPath.startsWith('/') || mcpPath.startsWith('//') || /[\\\s?#]/.test(mcpPath)) {
    throw new Error('The MCP endpoint must be a path on the disposable Hub');
  }
  const {runId, evidenceDir} = await createEvidenceRun(verifierRoot, values['evidence-dir']);
  const scratch = await mkdtemp(join(tmpdir(), 'agentcad-candidate-'));
  try {
    const candidateDir = await exportCandidate(verifierRoot, values.candidate, join(scratch, 'source'));
    const {createRuntime} = await import('./runtime.mjs');
    const {runRelease} = await import('../release.mjs');
    const runtime = createRuntime({candidateDir, verifierRoot, evidenceDir, runId});
    try {
      const ctx = {revision: values.candidate, verifierRevision: values.verifier, evidenceDir, runId, mcpPath};
      if (values['setup-probe']) {
        const probe = await validateProbe(candidateDir, values['setup-probe']);
        ctx.runSetupProbe = async params => {
          const result = await runtime.runSetupProbe(probe, params);
          ctx.record('candidate setup', {setupRunId: params.runId, ...result});
          return result;
        };
      }
      const {createCapture} = await import('./capture.mjs');
      const report = await runRelease(ctx, {
        ...runtime,
        capture: values.observe ? createCapture({observe: true}) : undefined,
        async checkRevision() {
          await verifyPin(verifierRoot, values.verifier);
          return verifyCommit(verifierRoot, values.candidate);
        },
      });
      return report.release === 'pass' ? 0 : 1;
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(scratch, {recursive: true, force: true});
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error('Official verification could not finish:', error.message);
  process.exitCode = 2;
}
