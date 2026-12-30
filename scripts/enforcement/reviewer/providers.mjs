// Adapted from graders/soft/providers.mjs at 748e6c86cb7c967e40f617d7850a31e438d3eefb.
// Only the review profile launches a reviewer. It gets a new disposable working
// directory, the packet on stdin and the signed-in profile login, never worker
// environment, project configuration, a Hub credential or caller-supplied CLI.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, dirname, delimiter } from 'node:path';

const outputLimit = 2 * 1024 * 1024;
const disabledCodexFeatures = [
  'apps', 'plugins', 'hooks', 'memories', 'multi_agent_v2', 'shell_tool', 'unified_exec',
  'browser_use', 'computer_use', 'image_generation',
];

// Diagnostics go into the report. Extract error fields, never the entire
// stdout envelope (it can include prompts, model reasoning and results).
function diagnostic(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\b(Bearer|Basic)\s+[\w+/=.:-]+/gi, '$1 [redacted]')
    .replace(/\b(?:sk-|github_pat_|ghp_)[\w-]+/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 600);
}

function claudeFailure(result) {
  if (result?.type !== 'result' || (!result.is_error && result.subtype === 'success')) return '';
  const errors = Array.isArray(result.errors) ? result.errors.filter(value => typeof value === 'string').join(' ') : '';
  return diagnostic(result.result) || diagnostic(errors) || diagnostic(result.subtype);
}

function codexFailure(event) {
  if (event?.type === 'turn.failed') return diagnostic(event.error?.message);
  if (event?.type === 'error') return diagnostic(event.message);
  if (event?.item?.type === 'error') return diagnostic(event.item.message);
  return '';
}

function exitDiagnostic(command, stdout, stderr) {
  if (command === 'claude') {
    try { return claudeFailure(JSON.parse(stdout)) || diagnostic(stderr); }
    catch { return diagnostic(stderr); }
  }
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const reason = codexFailure(JSON.parse(line));
      if (reason) return reason;
    } catch { /* CLI setup errors can precede structured output. */ }
  }
  return diagnostic(stderr);
}

// Codex's npm launcher starts a native child. On POSIX kill the entire
// process group so an interrupted evaluation cannot keep running or billing.
function runCommand({provider: command, binary, env, cwd, signal}, args, input = '') {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(binary, args, { env, cwd, detached, stdio: 'pipe', windowsHide: true });
    let failure;
    let inputClosedEarly = false;
    let size = 0;
    const stdout = [];
    const stderr = [];
    function stop(reason) {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') reject(error);
      }
    }
    const onAbort = () => stop(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    function collect(destination, chunk) {
      size += chunk.length;
      if (size > outputLimit) stop(new Error(command + ' exceeded the CLI output limit'));
      else destination.push(chunk);
    }
    child.stdout.on('data', chunk => collect(stdout, chunk));
    child.stderr.on('data', chunk => collect(stderr, chunk));
    child.on('error', error => { failure ??= error; });
    child.stdin.on('error', error => {
      // A provider may close stdin early when its options or credentials are
      // invalid. In that case its own exit status is the useful diagnostic.
      if (error.code === 'EPIPE') inputClosedEarly = true;
      else stop(error);
    });
    child.on('close', (code, terminatedBy) => {
      signal.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      const output = Buffer.concat(stdout).toString('utf8');
      if (code !== 0) {
        const reason = exitDiagnostic(command, output, Buffer.concat(stderr).toString('utf8'));
        return reject(new Error(`${command} exited with ${terminatedBy || code}${reason ? ' — ' + reason : ''}`));
      }
      if (inputClosedEarly) return reject(new Error(command + ' closed stdin before receiving the evaluation'));
      resolve(output);
    });
    child.stdin.end(input);
  });
}

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(label + ' returned invalid JSON'); }
}

function readClaudeResult(stdout) {
  const result = parseJson(stdout, 'Claude');
  if (result?.type !== 'result' || result.subtype !== 'success' || result.is_error !== false) {
    throw new Error(claudeFailure(result) || 'Claude did not finish successfully');
  }
  const models = Object.keys(result.modelUsage ?? {});
  if (!models.length || models.some(model => !model.startsWith('claude-')) || !result.session_id) {
    throw new Error('Claude did not identify the review session and model family');
  }
  return { judgment: result.structured_output, session: result.session_id, model: models.join(', '), warnings: [] };
}

function readCodexResult(stdout) {
  let session, message, model = null;
  let completed = false;
  const warnings = new Set();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = parseJson(line, 'Codex event stream');
    if (event?.type === 'thread.started') {
      if (session) throw new Error('Unexpected second review thread');
      session = event.thread_id;
    }
    if (typeof event?.model === 'string') model = event.model;
    if (event?.type === 'turn.failed' || event?.type === 'error') {
      throw new Error(codexFailure(event) || 'Codex grading turn failed');
    }
    if (event?.type === 'turn.completed') completed = true;
    if (event?.type?.startsWith('item.')) {
      // Nonfatal CLI notices have their own item type. A completed model
      // response can follow one; retain the notice as provenance.
      if (event.item?.type === 'error') {
        if (warnings.size < 8) warnings.add(codexFailure(event) || 'Codex reported a nonfatal error');
        continue;
      }
      if (!['agent_message', 'reasoning'].includes(event.item?.type)) {
        throw new Error('Codex used an unexpected grading item: ' + event.item?.type);
      }
      if (event.type === 'item.completed' && event.item.type === 'agent_message') message = event.item.text;
    }
  }
  if (!session || !completed || typeof message !== 'string') {
    throw new Error(['Codex did not complete a grading response', ...warnings].join(' — '));
  }
  return { judgment: parseJson(message, 'Codex final message'), session, model, warnings: [...warnings] };
}

// Check the designated requirements of the native executables measured on
// macOS. A writable launcher, a PATH lookup or a CLI-shaped JSON response
// cannot stand in for either installed application.
function nativeReviewer(provider, home) {
  if (process.platform !== 'darwin' || process.env.SV_PROFILE !== 'review' || process.env.SV_NO_SANDBOX) {
    throw new Error('A dedicated SandVault review profile is required.');
  }
  const claude = provider === 'claude';
  const candidates = claude ? [join(home, '.local/bin/claude')] : [
    '/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  ];
  const installed = candidates.find(file => existsSync(file));
  if (!installed) throw new Error('Native reviewer unavailable in the review profile.');
  const binary = realpathSync(installed);
  const requirement = 'identifier "' + (claude ? 'com.anthropic.claude-code' : 'codex') +
    '" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6]' +
    ' and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "' +
    (claude ? 'Q6L2SF6YDW' : '2DC432GLL2') + '"';
  const fingerprint = () => {
    const s = statSync(binary, { bigint: true });
    if (!s.isFile() || realpathSync(installed) !== binary) throw new Error('Unexpected reviewer installation.');
    return [s.dev, s.ino, s.size, s.ctimeNs].join('/');
  };
  const expected = fingerprint();
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, binary],
    { timeout: 15000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
  function check() {
    if (fingerprint() !== expected) throw new Error('Reviewer changed during inspection.');
  }
  check();
  return { binary, check };
}

export async function runProvider(provider, prompt, schema) {
  const { homedir, username } = userInfo();
  const path = [join(homedir, '.local/bin'), dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
  const env = { HOME: homedir, USER: username, LOGNAME: username, PATH: path, LANG: 'en_US.UTF-8' };
  const { binary, check } = nativeReviewer(provider, homedir);
  const signal = AbortSignal.timeout(180_000);
  const cwd = await mkdtemp(join(process.env.SV_WORKSPACE, 'unicomplex-review-'));
  const client = { provider, binary, env, cwd, signal };
  try {
    const cliVersion = (await runCommand(client, ['--version'])).trim();
    let result;
    if (provider === 'claude') {
      const auth = await runCommand(client, ['auth', 'status', '--json']);
      if (!cliVersion.includes('Claude Code') || parseJson(auth, 'Claude login')?.loggedIn !== true) {
        throw new Error('Sign in to Claude Code in the SandVault review profile.');
      }
      const args = ['--print', '--safe-mode', '--strict-mcp-config', '--tools', '',
        '--setting-sources', '', '--permission-mode', 'dontAsk', '--no-session-persistence',
        '--output-format', 'json', '--json-schema', JSON.stringify(schema)];
      result = readClaudeResult(await runCommand(client, args, prompt));
    } else if (provider === 'codex') {
      if (!cliVersion.startsWith('codex-cli ')) throw new Error('Unexpected Codex CLI');
      await runCommand(client, ['login', 'status']);
      const schemaPath = join(cwd, 'response-schema.json');
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const args = ['--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules',
        '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
        '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"', '-c', 'agents.enabled=false',
        '--enable', 'skip_host_skill_discovery', ...disabledCodexFeatures.flatMap(name => ['--disable', name]),
        '--output-schema', schemaPath, '-'];
      result = readCodexResult(await runCommand(client, args, prompt));
    } else throw new Error('Unknown reviewer');
    signal.throwIfAborted();
    check();
    return { ...result, cliVersion };
  } catch (error) {
    if (signal.aborted) throw new Error(provider + ' review timed out');
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
