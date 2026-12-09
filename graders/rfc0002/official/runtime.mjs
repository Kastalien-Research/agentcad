import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {runProbe} from './probe-relay.mjs';

const exec = promisify(execFile);
const nodeImage = 'node@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3';
const celld = {
  arm64: 'ghcr.io/denoland/celld@sha256:ebb5bd4b3de5d73f4c5370e469d581b7162a86b83b4d138ec7ac9887c7955fa6',
  amd64: 'ghcr.io/denoland/celld@sha256:fea88af9d184b7862419887c2dea0ffbd6ccc285ea9178cc3e712203cd3abc8e',
};

async function portsForRun() {
  const servers = [];
  try {
    const ports = {};
    for (const key of ['FS_PORT','HUB_PORT','CELL_A_PORT','CELL_B_PORT']) {
      const server = createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      servers.push(server);
      ports[key] = String(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
}

async function waitHealthy(url, timeout = 60000) {
  const deadline = Date.now() + timeout;
  let reason = 'no response';
  do {
    try {
      const response = await fetch(url + '/health', {signal:AbortSignal.timeout(3000), redirect:'error'});
      await response.body?.cancel();
      if (response.ok) return;
      reason = 'HTTP ' + response.status;
    } catch (error) { reason = error.message; }
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error('Health check timed out for ' + url + ': ' + reason);
}

async function logged(args, logPath, timeout = 600000) {
  const log = await open(logPath, 'w', 0o600);
  try {
    const proc = spawn('docker', args, {stdio:['ignore',log.fd,log.fd], timeout});
    const [exitCode, signal] = await once(proc, 'close');
    return {command:['docker', ...args], exitCode, signal, logPath};
  } finally { await log.close(); }
}

export function createRuntime({candidateDir, verifierRoot, evidenceDir, runId}) {
  assert.match(runId, /^[a-z0-9][a-z0-9-]{0,64}$/, 'invalid isolated run ID');
  const project = 'rfc0002-verify-' + runId;
  const root = join(verifierRoot, 'graders', 'rfc0002', 'official');
  const image = project + '-candidate';
  const deployer = project + '-deployer';
  const testsName = project + '-tests';
  const composeArgs = ['compose','--project-directory',root,'--env-file','/dev/null','-f',join(root, 'compose.yml'),'-p',project];
  let context;
  let env;
  let launched = false;
  let builtCandidate = false;
  let builtDeployer = false;
  const docker = (args, opts={}) => exec('docker', args, {cwd:root,timeout:300000,maxBuffer:8*1024*1024,...opts});
  const compose = args => docker([...composeArgs, ...args], {env});
  const logPath = name => join(evidenceDir, name + '.log');
  async function buildImage(target, tag) {
    // Only the nested candidate directory is supplied by the build agent.
    // Compose, Dockerfile, the root ignore file and deployment config belong
    // to this verifier. No host bind mount or Docker credential enters a job.
    const proxyArgs = ['HTTP_PROXY','HTTPS_PROXY','FTP_PROXY','ALL_PROXY','NO_PROXY'].flatMap(key =>
      ['--build-arg',key+'=','--build-arg',key.toLowerCase()+'=']);
    return logged(['build','--file',join(context, 'Dockerfile'),'--target',target,'--tag',tag,
      '--build-arg','NODE_IMAGE='+nodeImage,'--build-arg','CELLD_IMAGE='+env.CELLD_IMAGE,...proxyArgs,context],
      logPath(target === 'candidate' ? 'build' : 'deployer-build'));
  }
  async function build() {
    const {stdout} = await docker(['info','--format','{{.Architecture}}']);
    const aliases = {x86_64:'amd64',amd64:'amd64',aarch64:'arm64',arm64:'arm64'};
    const cellImage = celld[aliases[stdout.trim()]];
    if (!cellImage) throw new Error('Unsupported Docker engine architecture: ' + stdout.trim());
    env = {...process.env, ...(await portsForRun()), COMPOSE_DISABLE_ENV_FILE:'1', CELLD_IMAGE:cellImage,
      NODE_IMAGE:nodeImage, CANDIDATE_IMAGE:image, DEPLOYER_IMAGE:deployer};
    context = await mkdtemp(join(tmpdir(), 'rfc0002-context-'));
    await cp(candidateDir,join(context, 'candidate'),{recursive:true,verbatimSymlinks:true});
    await cp(join(root,'Dockerfile'),join(context,'Dockerfile'));
    const reference = join(context, 'reference');
    await mkdir(reference);
    for (const file of ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','celld.workspace.wrangler.jsonc','src/celld']) {
      await cp(join(verifierRoot,file), join(reference,file), {recursive:true,verbatimSymlinks:true});
    }
    await cp(join(root,'oracle'), join(context,'oracle'), {recursive:true});
    await writeFile(join(context,'.dockerignore'), 'candidate/.git\n');
    const result = await buildImage('candidate', image);
    builtCandidate = result.exitCode === 0;
    if (builtCandidate) {
      const {stdout: id} = await docker(['image','inspect','--format','{{.Id}}',image]);
      result.imageId = id.trim();
    }
    return result;
  }
  async function normalTests() {
    if (!builtCandidate) throw new Error('Candidate image did not build');
    return logged(['run','--rm','--name',testsName,'--network=none','--cap-drop=ALL','--security-opt=no-new-privileges',
      '--pids-limit=512','--memory=4g','--user=1000:1000',image,'pnpm','test'],logPath('normalTests'));
  }
  const url = port => 'http://127.0.0.1:' + port;
  async function startFilesystem(ctx) {
    launched = true;
    await compose(['up','--detach','--no-build','ingress','filesystem-hub']);
    ctx.filesystemHubUrl = url(env.FS_PORT);
    await waitHealthy(ctx.filesystemHubUrl);
    return () => compose(['stop','filesystem-hub']);
  }
  async function startStack(ctx) {
    const result = await buildImage('deployer', deployer);
    builtDeployer = result.exitCode === 0;
    if (!builtDeployer) throw new Error('Deployer build failed. See ' + result.logPath);
    const {stdout: worker} = await docker(['run','--rm','--network=none','--entrypoint','cat',deployer,'/oracle/verification.json']);
    ctx.record('verified-cell-worker', JSON.parse(worker));
    launched = true;
    await compose(['up','--detach','--no-build','ingress','team-hub','celld-a','celld-b']);
    ctx.hubUrl = url(env.HUB_PORT);
    ctx.cellUrls = [url(env.CELL_A_PORT),url(env.CELL_B_PORT)];
    ctx.mcpUrl = new URL(ctx.mcpPath ?? '/mcp',ctx.hubUrl).href;
    await Promise.all([ctx.hubUrl,...ctx.cellUrls].map(address => waitHealthy(address)));
    ctx.record('stack',{project, image:env.CELLD_IMAGE, hub:ctx.hubUrl, cells:ctx.cellUrls});
    ctx.restartHub = async () => {
      await compose(['restart','team-hub']);
      await waitHealthy(ctx.hubUrl);
      ctx.record('restart',{service:'team-hub'});
    };
    ctx.stopCells = async () => {
      await compose(['stop','celld-a','celld-b']);
      const {stdout} = await compose(['ps','--status','running','--services']);
      const active = stdout.trim().split(/\s+/);
      assert.ok(active.includes('team-hub') && !active.some(s => s==='celld-a' || s==='celld-b'));
      await waitHealthy(ctx.hubUrl);
      ctx.record('outage',{services:['celld-a','celld-b']});
    };
    ctx.startCells = async () => {
      await compose(['start','celld-a','celld-b']);
      await Promise.all(ctx.cellUrls.map(address => waitHealthy(address)));
      ctx.record('restored',{services:['celld-a','celld-b']});
    };
    return () => compose(['stop','team-hub','celld-a','celld-b']);
  }
  async function close() {
    const errors = [];
    async function attempt(fn) {
      try { await fn(); } catch (error) { errors.push(error); }
    }
    if (launched) {
      await attempt(async () => {
        const {stdout,stderr} = await compose(['logs','--no-color','--tail','2000']);
        await writeFile(logPath('compose'),stdout+stderr,{mode:0o600});
      });
      await attempt(() => compose(['down','--volumes','--remove-orphans']));
    }
    if (builtCandidate) {
      await attempt(async () => {
        try { await docker(['rm','-f',testsName]); }
        catch (error) { if (!/No such container/i.test(error.stderr ?? '')) throw error; }
      });
      await attempt(() => docker(['image','rm',image]));
    }
    if (builtDeployer) await attempt(() => docker(['image','rm',deployer]));
    if (context) await attempt(() => rm(context,{recursive:true,force:true}));
    if (errors.length) throw new AggregateError(errors, 'Verifier cleanup failed: ' + errors.map(e=>e.message).join(', '));
  }
  return {build, normalTests, startFilesystem, startStack, close,
    runSetupProbe:(probePath, endpoints) => runProbe({name:project,nodeImage,candidateImage:image,probePath,...endpoints})};
}
