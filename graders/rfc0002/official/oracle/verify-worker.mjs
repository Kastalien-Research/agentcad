import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function checkConfig(reference, candidate) {
  assert.deepEqual(candidate, reference, 'Deployment config differs from the approved WorkspaceCell');
}

export function checkBundle(reference, candidate, label) {
  assert.ok(candidate.equals(reference), label + ' deployed worker bytes differ from the approved WorkspaceCell');
}

function readConfig(path) {
  const ts = createRequire(import.meta.url)('/oracle/typescript.cjs');
  const {config, error} = ts.parseConfigFileTextToJson(path, readFileSync(path, 'utf8'));
  if (error) throw new Error('Invalid deployment configuration at ' + path);
  return config;
}

function capture() {
  const approved = readConfig('/oracle/approved.wrangler.jsonc');
  const file = '/project/workspace.wrangler.jsonc';
  checkConfig(approved, readConfig(file));
  // One input tree per build stage, always at the real production path. The
  // engine resolves the config and selects the real esbuild arguments.
  execFileSync('/usr/local/bin/celld', ['deploy','--dry-run','--bucket','s3://cells','--config',file], {
    cwd: '/project', stdio: 'inherit', timeout: 60000,
    env: {...process.env, CELLD_ESBUILD: '/oracle/capture-esbuild.mjs', CAPTURE_WORKER: '/oracle/captured.js'},
  });
  copyFileSync(file, '/oracle/deployment.jsonc');
}

function verify() {
  const reference = readFileSync('/oracle/reference.js');
  const original = readFileSync('/oracle/original.js');
  const built = readFileSync('/oracle/worker.js');
  checkBundle(reference, original, 'Committed candidate');
  checkBundle(reference, built, 'Built candidate');

  const {main} = readConfig('/project/workspace.wrangler.jsonc');
  const entry = typeof main === 'string' && resolve('/project', main);
  if (!entry || !entry.startsWith('/project/src/celld/')) throw new Error('Unsupported approved cell entry');
  mkdirSync(dirname(entry), {recursive:true});
  // celld resolves the configured path before asking its bundler for bytes.
  writeFileSync(entry, built);
  const report = {entry:main, sha256:createHash('sha256').update(built).digest('hex'), bytes:built.length};
  writeFileSync('/oracle/verification.json', JSON.stringify(report) + '\n');
  console.log('Verified WorkspaceCell', report.sha256, report.bytes);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  switch (process.argv[2]) {
    case 'capture': capture(); break;
    case 'verify': verify(); break;
    default: throw new Error('Expected capture or verify');
  }
}
