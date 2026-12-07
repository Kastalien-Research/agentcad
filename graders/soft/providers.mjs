import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const outputLimit = 2 * 1024 * 1024;
const disabledCodexFeatures = [
  'apps', 'plugins', 'hooks', 'memories', 'multi_agent', 'shell_tool', 'unified_exec',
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
function runCommand(command, args, cwd, input, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { cwd, detached, stdio: 'pipe', windowsHide: true });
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
  return { judgment: result.structured_output, model: models.length === 1 ? models[0] : null, warnings: [] };
}

function readCodexResult(stdout) {
  let message;
  let completed = false;
  const warnings = new Set();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = parseJson(line, 'Codex event stream');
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
  if (!completed || typeof message !== 'string') {
    throw new Error(['Codex did not complete a grading response', ...warnings].join(' — '));
  }
  return { judgment: parseJson(message, 'Codex final message'), model: null, warnings: [...warnings] };
}

export async function runProvider({ provider, model, prompt, schema, timeoutMs = 120_000, signal }) {
  if (!['claude', 'codex'].includes(provider)) throw new Error('Unknown grader provider');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('timeoutMs must be a positive 32-bit integer');
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'agentcad-soft-grader-'));
  const modelArgs = model ? ['--model', model] : [];
  try {
    const cliVersion = (await runCommand(provider, ['--version'], cwd, '', deadline)).trim();
    let result;
    if (provider === 'claude') {
      const args = ['--print', '--safe-mode', '--strict-mcp-config', '--tools', '',
        '--permission-mode', 'dontAsk', '--no-session-persistence', '--output-format', 'json',
        '--json-schema', JSON.stringify(schema), ...modelArgs];
      result = readClaudeResult(await runCommand(provider, args, cwd, prompt, deadline));
    } else {
      const schemaPath = join(cwd, 'response-schema.json');
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const args = ['--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules',
        '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
        '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
        '--enable', 'skip_host_skill_discovery', ...disabledCodexFeatures.flatMap(name => ['--disable', name]),
        '--output-schema', schemaPath, ...modelArgs, '-'];
      result = readCodexResult(await runCommand(provider, args, cwd, prompt, deadline));
    }
    if (!result.judgment || typeof result.judgment !== 'object' || Array.isArray(result.judgment)) {
      throw new Error(provider + ' returned no structured grading object');
    }
    return { ...result, cliVersion: cliVersion || null };
  } catch (error) {
    if (timeout.aborted && deadline.reason === timeout.reason) throw new Error(provider + ' timed out');
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
