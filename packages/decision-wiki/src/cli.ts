#!/usr/bin/env node
// decision-wiki CLI. The only place that reads stdin, writes stdout, and sets exit codes.
//
//   init | decide | generate | lint [--strict] | check <base> <head> | hook <event>
//
// Exit codes: 0 ok, 1 command failure, 2 usage error. Hooks never exit non-zero.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkRange, formatCheck } from './core/check.ts';
import { ConfigError, loadRepo } from './core/config.ts';
import type { Repo } from './core/config.ts';
import { runHook } from './core/hooks.ts';
import { deny } from './core/delivery.ts';
import type { HookEvent, HookInput } from './core/hooks.ts';
import { init, InitError } from './core/init.ts';
import { LedgerError, writeDecision } from './core/ledger.ts';
import { formatFinding, lint } from './core/lint.ts';
import { generate } from './core/render.ts';
import { withLedgerWrite } from './core/publication.ts';
import { modulesForPaths } from './core/modules.ts';
import { readState } from './core/state.ts';

const USAGE = `usage: decision-wiki <command> [options]

commands:
  init                          write config, wiki skeleton, ledger dir, gitignore entry
  decide --statement S --rationale R [--alternatives A] [--evidence E] [--reversal V]
         [--module m]... [--supersedes D-NNNN] [--provisional] [--session id]
                                append a decision record and regenerate (text flags accept @path;
                                with --session and no --module, modules are inferred from touched files)
  generate                      render wiki pages and index from the ledger (idempotent)
  lint [--strict]               check ledger and wiki; exit 1 on errors (warnings too under --strict)
  check <base> <head>           exit 1 when a gated module changed in base..head with no record added
  hook <session-start|pre-tool-use|post-tool-batch|pre-model-request|stop>
                                run a hook handler over JSON on stdin

global options (before the command):
  -C <dir>                      run as if started in <dir>; skills pass "\${CLAUDE_PROJECT_DIR}" so
                                records land in the project even when the shell's cwd differs`;

class UsageError extends Error {}

const HOOK_EVENTS: HookEvent[] = ['session-start', 'pre-tool-use', 'post-tool-batch', 'pre-model-request', 'stop'];

function out(line: string): void {
  process.stdout.write(line + '\n');
}

function err(line: string): void {
  process.stderr.write(line + '\n');
}

function repoFromCwd(): Repo {
  return loadRepo(process.cwd());
}

function readTextFlag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.startsWith('@')) return readFileSync(resolve(process.cwd(), value.slice(1)), 'utf8');
  return value;
}

function cmdInit(): number {
  const created = init(process.cwd());
  for (const p of created) out(`created ${p}`);
  return 0;
}

function cmdDecide(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      statement: { type: 'string' },
      rationale: { type: 'string' },
      alternatives: { type: 'string' },
      evidence: { type: 'string' },
      reversal: { type: 'string' },
      module: { type: 'string', multiple: true },
      supersedes: { type: 'string' },
      provisional: { type: 'boolean', default: false },
      session: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const statement = readTextFlag(values.statement);
  const rationale = readTextFlag(values.rationale);
  if (!statement || statement.trim() === '') throw new UsageError('--statement is required');
  if (!rationale || rationale.trim() === '') throw new UsageError('--rationale is required');
  const repo = repoFromCwd();
  let files: string[] = [];
  if (values.session) {
    files = readState(repo, values.session, new Date())?.touched ?? [];
  }
  let modules = values.module ?? [];
  if (modules.length === 0) {
    if (!values.session) throw new UsageError('at least one --module is required ("*" for global) unless --session is given');
    modules = modulesForPaths(repo, files);
    if (modules.length === 0) {
      throw new UsageError(`--module is required: session ${values.session} touched no file in a configured module, so none can be inferred`);
    }
  }
  const input = {
    statement,
    rationale,
    alternatives: readTextFlag(values.alternatives),
    evidence: readTextFlag(values.evidence),
    reversal: readTextFlag(values.reversal),
    modules,
    supersedes: values.supersedes,
    provisional: values.provisional,
    session: values.session,
    files,
  };
  const rec = withLedgerWrite(repo, () => {
    const record = writeDecision(repo, input, new Date());
    try {
      generate(repo);
    } catch (error) {
      throw new LedgerError(`${record.id} was appended but generation failed. Inspect it before retrying. ${(error as Error).message}`);
    }
    return record;
  });
  out(rec.id);
  return 0;
}

function cmdGenerate(): number {
  const written = generate(repoFromCwd());
  for (const p of written) out(`wrote ${p}`);
  return 0;
}

function cmdLint(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: { strict: { type: 'boolean', default: false } }, strict: true });
  const strict = values.strict === true;
  const result = lint(repoFromCwd(), strict);
  for (const f of result.findings) out(formatFinding(f, strict));
  const errors = result.findings.filter((f) => f.severity === 'error').length;
  const warnings = result.findings.length - errors;
  out(`lint: ${errors} error(s), ${warnings} warning(s)${strict ? ' [strict]' : ''}`);
  return result.failed ? 1 : 0;
}

function cmdCheck(argv: string[]): number {
  if (argv.length !== 2) throw new UsageError('check requires <base> <head>');
  const result = checkRange(repoFromCwd(), argv[0], argv[1]);
  out(formatCheck(result));
  return result.ok ? 0 : 1;
}

function readStdinJson(): HookInput {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return {};
  }
  if (raw.trim() === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('hook input must be a JSON object');
  return parsed as HookInput;
}

/** A failed preflight cannot authorize a change. Other lifecycle events remain best effort. */
function cmdHook(argv: string[]): number {
  const event = argv[0] as HookEvent | undefined;
  if (!event || !HOOK_EVENTS.includes(event)) {
    err(`decision-wiki: unknown hook event "${argv[0] ?? ''}" (expected ${HOOK_EVENTS.join('|')})`);
    return 0;
  }
  try {
    const input = readStdinJson();
    const output = runHook(event, input);
    if (output !== null) process.stdout.write(JSON.stringify(output));
  } catch (e) {
    const message = `decision-wiki: ${event} hook error: ${(e as Error).message}`;
    if (event === 'pre-tool-use') process.stdout.write(JSON.stringify(deny(message)));
    err(message);
  }
  return 0;
}

function main(argv: string[]): number {
  if (argv[0] === '-C' || argv[0] === '--cwd') {
    const dir = argv[1];
    if (!dir) throw new UsageError('-C requires a directory');
    try {
      process.chdir(dir);
    } catch {
      throw new UsageError(`-C: cannot change to directory "${dir}"`);
    }
    argv = argv.slice(2);
  }
  const [command, ...rest] = argv;
  switch (command) {
    case 'init':
      return cmdInit();
    case 'decide':
      return cmdDecide(rest);
    case 'generate':
      return cmdGenerate();
    case 'lint':
      return cmdLint(rest);
    case 'check':
      return cmdCheck(rest);
    case 'hook':
      return cmdHook(rest);
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      out(USAGE);
      return command === undefined ? 2 : 0;
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError || (e instanceof TypeError && (e as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS'))) {
    err(`decision-wiki: ${(e as Error).message}`);
    err(USAGE);
    process.exitCode = 2;
  } else if (e instanceof ConfigError || e instanceof LedgerError || e instanceof InitError) {
    err(`decision-wiki: ${e.message}`);
    process.exitCode = 1;
  } else {
    err(`decision-wiki: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
