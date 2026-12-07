import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { openSync, closeSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export async function runCommand(command, args, cwd, logPath, timeout) {
  const fd = openSync(logPath, 'w', 0o600);
  try {
    const child = spawn(command, args, { cwd, stdio: ['ignore', fd, fd], timeout });
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
    });
    return { command: [command, ...args], ...status, logPath };
  } finally {
    closeSync(fd);
  }
}

// Allocate a loopback port for the existing Hub, which takes a port via its environment.
async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return { port, release: () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())) };
}

// Only use the repo's stack controller after the build. The evidence-only gates
// can still give a verdict when the build, Docker, or an upstream image is unavailable.
export async function startFilesystem(ctx) {
  const { httpOk, pollUntil } = await import('../../dist/celld/integration/stack.js');
  const { port, release } = await reservePort();
  await release();
  const url = 'http://127.0.0.1:' + port;
  const dataDir = join(ctx.evidenceDir, 'fs-data');
  mkdirSync(dataDir);
  const fd = openSync(join(ctx.evidenceDir, 'filesystem-hub.log'), 'w', 0o600);
  let child;
  try {
    child = spawn(process.execPath, ['dist/index.js'], {
      cwd: ctx.repoRoot, stdio: ['ignore', fd, fd],
      env: { ...process.env, THOUGHTBOX_STORAGE: 'fs', HUB_DATA_DIR: dataDir, HOST: '127.0.0.1',
        PORT: String(port), HUB_CELLD_ENDPOINTS: '', HUB_CELLD_REQUIRED: 'false' },
    });
  } finally {
    closeSync(fd);
  }
  const ended = new Promise(resolve => {
    child.once('error', err => resolve(err.message));
    child.once('exit', (code, signal) => resolve(signal || String(code)));
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    // A hung Hub must not leave the release command waiting forever.
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await ended; } finally { clearTimeout(timer); }
  };
  try {
    await Promise.race([
      pollUntil('filesystem-only Hub', 15000, 150, () => httpOk(url + '/health')),
      ended.then(reason => { throw new Error('filesystem-only Hub exited: ' + reason); }),
    ]);
    ctx.filesystemHubUrl = url;
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startStack(ctx) {
  const { compose, dumpLogs, httpOk, pollUntil, resolveCelldImage, stageEsbuild } =
    await import('../../dist/celld/integration/stack.js');
  const image = await resolveCelldImage(ctx.repoRoot);
  await stageEsbuild(ctx.repoRoot);
  const ports = [];
  try {
    for (let i = 0; i < 3; i++) ports.push(await reservePort());
  } finally {
    await Promise.all(ports.map(reservation => reservation.release()));
  }
  const [hubPort, celldAPort, celldBPort] = ports.map(({ port }) => '127.0.0.1:' + port);
  const config = {
    repoRoot: ctx.repoRoot,
    projectName: 'rfc0002-' + ctx.runId,
    evidenceDir: ctx.evidenceDir,
    // Fixed per run so the endpoint survives stop/start. A bind race fails startup.
    hubPort, celldAPort, celldBPort,
  };
  const docker = args => compose(config, image, args);
  const urlFor = async (service, port) => {
    const { stdout } = await docker(['port', service, String(port)]);
    const address = stdout.trim();
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/, 'unexpected binding for ' + service);
    return 'http://' + address;
  };
  const stop = async () => {
    await dumpLogs(config, image, 'end');
    await docker(['down', '-v', '--remove-orphans']);
  };
  try {
    await docker(['up', '-d', '--build']);
    ctx.hubUrl = await urlFor('team-hub', 1731);
    ctx.cellUrls = await Promise.all(['celld-a', 'celld-b'].map(service => urlFor(service, 8080)));
    ctx.mcpUrl = new URL(ctx.mcpPath, ctx.hubUrl).href;
    const healthy = async urls => {
      for (const url of urls) await pollUntil(url + '/health', 60000, 250, () => httpOk(url + '/health'));
    };
    await healthy([ctx.hubUrl, ...ctx.cellUrls]);
    ctx.record('stack', { project: config.projectName, image, hub: ctx.hubUrl, cells: ctx.cellUrls });
    ctx.restartHub = async () => {
      await docker(['restart', 'team-hub']);
      await healthy([ctx.hubUrl]);
      ctx.record('restart', { service: 'team-hub' });
    };
    ctx.stopCells = async () => {
      await docker(['stop', 'celld-a', 'celld-b']);
      const { stdout } = await docker(['ps', '--status', 'running', '--services']);
      const running = stdout.trim().split(/\s+/);
      assert.ok(running.includes('team-hub') && !running.includes('celld-a') && !running.includes('celld-b'),
        'could not isolate cell outage from Hub availability');
      await healthy([ctx.hubUrl]);
      ctx.record('outage', { services: ['celld-a', 'celld-b'] });
    };
    ctx.startCells = async () => {
      await docker(['start', 'celld-a', 'celld-b']);
      await healthy(ctx.cellUrls);
      ctx.record('restored', { services: ['celld-a', 'celld-b'] });
    };
    return stop;
  } catch (error) {
    try { await stop(); } catch (cleanup) { console.error('Stack cleanup:', cleanup.message); }
    throw error;
  }
}
