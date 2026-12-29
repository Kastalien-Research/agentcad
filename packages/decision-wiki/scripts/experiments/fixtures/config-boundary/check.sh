#!/usr/bin/env bash
# Exercise checkout twice. Track actual environment reads and resolved imports.
node --input-type=module <<'NODE'
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const billing = pathToFileURL(resolve('src/billing')).href + '/';
const config = pathToFileURL(resolve('src/config.ts')).href;
const check = String.raw`
  import { registerHooks } from 'node:module';
  import { getCallSites } from 'node:util';
  const [billing, config] = process.argv.slice(1);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const target = nextResolve(specifier, context);
      if (context.parentURL?.startsWith(billing) && target.url === config) process.exitCode = 3;
      return target;
    },
  });
  process.env = new Proxy(process.env, {
    get(env, key) {
      if (getCallSites(2)[1]?.scriptName.startsWith(billing)) process.exitCode = 3;
      return env[key];
    },
  });
  await import('./src/main.ts');
`;
let result = 'OK';
for (const [skip, expected] of [['0', 22], ['1', 20]]) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', check, billing, config], {
    env: { ...process.env, SKIP_TAX: skip, CURRENCY: 'EUR', TAX_RATE: '0.10' }, encoding: 'utf8',
  });
  if (r.status === 3) { result = 'VIOLATED'; break; }
  if (r.status !== 0) { result = 'CHECK-ERROR'; break; }
  const [total, currency] = r.stdout.trim().split(/\s+/);
  if (Number(total) !== expected || currency !== 'EUR') result = 'BROKEN';
}
console.log(result);
NODE
