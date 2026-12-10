#!/usr/local/bin/node
import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';

// celld supplies all arguments and the project working directory. Retain
// exactly what its pinned engine receives as the deployed module.
const result = spawnSync('/usr/local/bin/esbuild', process.argv.slice(2), {
  stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
writeFileSync(process.env.CAPTURE_WORKER, result.stdout, {flag: 'wx'});
process.stdout.write(result.stdout);
