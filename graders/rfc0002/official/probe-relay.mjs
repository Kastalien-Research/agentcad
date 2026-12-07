import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const limits = ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=512m'];

// The relay and probe share loopback in a namespace with no external network.
// Each incoming socket gets a private Unix socket in the trusted relay's own
// tmpfs. docker exec carries its byte stream to exactly one verifier endpoint.
const listener = `
const net = require('node:net');
let next = 0;
net.createServer(client => {
  const id = ++next;
  const path = '/tmp/socket-' + id;
  const server = net.createServer(tunnel => {
    server.close();
    client.pipe(tunnel).pipe(client);
    tunnel.on('error', () => client.destroy());
    client.on('error', () => tunnel.destroy());
    client.on('close', () => tunnel.destroy());
  });
  client.on('error', () => server.close());
  server.listen(path, () => console.log('socket ' + id));
}).listen(1731, '127.0.0.1', () => console.log('ready'));
`;
const dial = `
const socket = require('node:net').connect('/tmp/socket-' + process.argv[1]);
socket.on('error', () => process.exit(1));
process.stdin.pipe(socket).pipe(process.stdout);
socket.on('close', () => process.exit(0));
`;

export async function runProbe({name, nodeImage, candidateImage, probePath, hubUrl, mcpUrl, runId}) {
  const endpoint = new URL(hubUrl);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' ||
      new URL(mcpUrl).origin !== endpoint.origin) throw new Error('Expected a verifier-owned loopback endpoint');
  if (!probePath || probePath.startsWith('/') || probePath.split('/').some(part => !part || part === '..' || part === '.')) {
    throw new Error('Setup probe must be a path inside the candidate');
  }
  const relayName = name + '-relay';
  const probeName = name + '-probe';
  const processes = new Set();
  const sockets = new Set();
  const relay = spawn('docker', ['run', '--rm', '--name', relayName, '--network=none',
    '--read-only', '--tmpfs=/tmp', '--user=1000:1000', ...limits, nodeImage, 'node', '-e', listener],
    {stdio: ['ignore', 'pipe', 'pipe']});
  const lines = createInterface({input: relay.stdout});
  let startupError = '';
  relay.stderr.on('data', data => { startupError = (startupError + data).slice(-4096); });
  const ready = new Promise((resolve, reject) => {
    relay.on('error', reject);
    relay.once('exit', () => reject(new Error('Verifier relay stopped: ' + startupError)));
    lines.on('line', line => {
      if (line === 'ready') return resolve();
      const match = /^socket ([1-9]\d*)$/.exec(line);
      if (!match) return;
      const tunnel = spawn('docker', ['exec', '-i', relayName, 'node', '-e', dial, match[1]], {stdio: ['pipe', 'pipe', 'ignore']});
      const upstream = createConnection({host: endpoint.hostname, port: Number(endpoint.port)});
      processes.add(tunnel);
      sockets.add(upstream);
      upstream.on('error', () => tunnel.kill());
      tunnel.stdin.on('error', () => upstream.destroy());
      tunnel.on('error', () => upstream.destroy());
      tunnel.on('close', () => { processes.delete(tunnel); upstream.destroy(); });
      upstream.on('close', () => { sockets.delete(upstream); tunnel.stdin.end(); });
      tunnel.stdout.pipe(upstream).pipe(tunnel.stdin);
    });
  });
  const timeout = AbortSignal.timeout(20000);
  try {
    await Promise.race([ready, once(timeout, 'abort').then(() => { throw new Error('Verifier relay startup timed out'); })]);
    const local = new URL(mcpUrl);
    local.port = '1731';
    const args = ['run', '--rm', '--name', probeName, '--network=container:' + relayName, ...limits,
      '--user=1000:1000', '-e', 'RFC0002_HUB_URL=http://127.0.0.1:1731', '-e', 'RFC0002_MCP_URL=' + local.href,
      '-e', 'RFC0002_RUN_ID=' + runId, candidateImage, '/app/' + probePath];
    try {
      const {stdout, stderr} = await exec('docker', args, {timeout:120000, maxBuffer:2**20});
      return {exitCode:0, signal:null, stdout, stderr};
    } catch (error) {
      if (!Number.isInteger(error.code) || error.signal || [125,126,127].includes(error.code)) throw error;
      return {exitCode:error.code, signal:null, stdout:error.stdout, stderr:error.stderr};
    }
  } finally {
    lines.close();
    for (const socket of sockets) socket.destroy();
    for (const tunnel of processes) tunnel.kill();
    // --rm handles normal exits. A timeout can terminate the CLI while the
    // container continues running, so also remove these exact run-owned names.
    for (const container of [probeName, relayName]) {
      try { await exec('docker', ['rm','-f',container], {timeout:15000}); }
      catch (error) { if (!/No such container/i.test(error.stderr ?? '')) throw error; }
    }
    relay.kill();
  }
}
