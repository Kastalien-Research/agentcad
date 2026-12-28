// Hook contract tests: spawn the real CLI with real stdin JSON in a temp repo.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { verifyContext } from '../grading/context.ts';
import { loadLedger } from '../src/core/ledger.ts';
import { CLI, addRecord, makeRepo, seed, runClaudeHook as runHook } from './helpers.ts';
import type { TempRepo } from './helpers.ts';

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

const SESSION = 'sess-0001';

/** `sessionId: null` means the hook input carries no session_id at all. */
function preInput(t: TempRepo, rel: string, sessionId: string | null = SESSION, tool = 'Edit'): Record<string, unknown> {
  return {
    ...(sessionId === null ? {} : { session_id: sessionId }),
    cwd: t.root,
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: tool === 'NotebookEdit' ? { notebook_path: join(t.root, rel) } : { file_path: join(t.root, rel), old_string: 'a', new_string: 'b' },
  };
}

function stopInput(t: TempRepo, sessionId: string | null = SESSION): Record<string, unknown> {
  return { ...(sessionId === null ? {} : { session_id: sessionId }), cwd: t.root, hook_event_name: 'Stop', stop_hook_active: false };
}

function hso(r: Run): Record<string, unknown> {
  return (r.json?.hookSpecificOutput ?? {}) as Record<string, unknown>;
}

function stateFile(t: TempRepo, sessionId: string): string {
  return join(t.root, '.claude', 'state', 'decision-wiki', `${sessionId}.json`);
}

function readState(t: TempRepo, sessionId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(stateFile(t, sessionId), 'utf8'));
}

/** Surface a module (deny) and then touch the file (allow), the way a real session does. */
function touch(t: TempRepo, rel: string, sessionId: string): void {
  runHook(t.root, 'pre-tool-use', preInput(t, rel, sessionId));
  runHook(t.root, 'pre-tool-use', preInput(t, rel, sessionId));
}

const TWO_GATED = {
  core: { globs: ['src/core/**'], why: 'core logic', gate: true },
  cli: { globs: ['src/cli.ts', 'bin/**'], why: 'entrypoint', gate: false },
  hooks: { globs: ['hooks/**'], why: 'hook wiring', gate: true },
};

describe('hook contract', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo();
    seed(t, [{ id: 'D-0001', modules: ['core'], statement: 'Core uses pure functions' }]);
  });
  after(() => t.cleanup());

  it('SessionStart with config emits additionalContext and creates state with a knownIds snapshot (H2)', () => {
    const r = runHook(t.root, 'session-start', { session_id: SESSION, cwd: t.root, hook_event_name: 'SessionStart', source: 'startup' });
    assert.equal(r.status, 0, r.stderr);
    const out = hso(r);
    assert.equal(out.hookEventName, 'SessionStart');
    assert.equal(typeof out.additionalContext, 'string');
    const state = readState(t, SESSION);
    assert.deepEqual(state.knownIds, ['D-0001']);
    assert.deepEqual(state.surfaced, []);
    assert.deepEqual(state.touched, []);
    assert.deepEqual(state.stopBlockedFor, []);
    assert.equal(state.startedAt, new Date(String(state.startedAt)).toISOString());
  });

  it('SessionStart on resume keeps the existing snapshot', () => {
    addRecord(t, { id: 'D-0002', modules: ['cli'], statement: 'Added between start and resume' });
    runHook(t.root, 'session-start', { session_id: SESSION, cwd: t.root, source: 'resume' });
    assert.deepEqual(readState(t, SESSION).knownIds, ['D-0001']);
  });

  it('SessionStart without config exits 0 with no output', () => {
    const bare = mkdtempSync(join(tmpdir(), 'decision-wiki-bare-'));
    try {
      const r = runHook(bare, 'session-start', { session_id: 'x', cwd: bare, hook_event_name: 'SessionStart', source: 'startup' });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
      const p = runHook(bare, 'pre-tool-use', { session_id: 'x', cwd: bare, tool_name: 'Edit', tool_input: { file_path: join(bare, 'src/core/a.ts') } });
      assert.equal(p.status, 0);
      assert.equal(p.stdout, '');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('SessionStart prunes state files older than seven days', () => {
    const stale = join(t.root, '.claude', 'state', 'decision-wiki', 'old-session.json');
    writeFileSync(stale, '{}');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    utimesSync(stale, eightDaysAgo, eightDaysAgo);
    runHook(t.root, 'session-start', { session_id: SESSION, cwd: t.root, source: 'resume' });
    assert.equal(existsSync(stale), false);
  });

  it('PreToolUse first touch denies with all governing fields', () => {
    const r = runHook(t.root, 'pre-tool-use', preInput(t, 'src/core/ledger.ts'));
    assert.equal(r.status, 0, r.stderr);
    const out = hso(r);
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.equal(out.permissionDecision, 'deny');
    verifyContext(String(out.permissionDecisionReason), [
      { id: 'D-0001', modules: ['core'], statement: 'Core uses pure functions', rationale: 'Because.', reversal: '' },
    ]);
    assert.deepEqual(readState(t, SESSION).touched, []);
    assert.equal(r.json?.decision, undefined, 'no legacy top-level decision field');
  });

  it('PreToolUse retry allows silently and records the touched path', () => {
    const r = runHook(t.root, 'pre-tool-use', preInput(t, 'src/core/ledger.ts'));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    const state = readState(t, SESSION);
    assert.deepEqual(state.surfaced, ['core']);
    assert.deepEqual(state.touched, ['src/core/ledger.ts']);
  });

  it('PreToolUse surfaces a second module once, including via NotebookEdit', () => {
    const r = runHook(t.root, 'pre-tool-use', preInput(t, 'bin/tool.ipynb', SESSION, 'NotebookEdit'));
    assert.equal(hso(r).permissionDecision, 'deny');
    verifyContext(String(hso(r).permissionDecisionReason), [
      { id: 'D-0002', modules: ['cli'], statement: 'Added between start and resume', rationale: 'Because.', reversal: '' },
    ]);
    const again = runHook(t.root, 'pre-tool-use', preInput(t, 'bin/tool.ipynb', SESSION, 'NotebookEdit'));
    assert.equal(again.stdout, '');
  });

  it('PreToolUse without SessionStart creates state lazily with the snapshot taken then (H2)', () => {
    const s = 'sess-lazy';
    assert.equal(existsSync(stateFile(t, s)), false);
    runHook(t.root, 'pre-tool-use', preInput(t, 'src/core/ledger.ts', s));
    const state = readState(t, s);
    assert.deepEqual(state.knownIds, ['D-0001', 'D-0002']);
    assert.deepEqual(state.surfaced, ['core']);
  });

  it('Stop without SessionStart creates state lazily and allows (nothing touched)', () => {
    const s = 'sess-lazy-stop';
    const r = runHook(t.root, 'stop', stopInput(t, s));
    assert.equal(r.stdout, '');
    assert.deepEqual(readState(t, s).knownIds, ['D-0001', 'D-0002']);
  });

  it('PreToolUse on an unmapped path allows with no output', () => {
    const r = runHook(t.root, 'pre-tool-use', preInput(t, 'README.md', 'fresh-session'));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('PreToolUse on wiki, ledger, and state paths allows with no output', () => {
    for (const rel of ['docs/wiki/core.md', 'decisions/D-0009.md', '.claude/state/decision-wiki/x.json']) {
      const r = runHook(t.root, 'pre-tool-use', preInput(t, rel, 'fresh-session'));
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '', rel);
    }
  });

  it('hooks without a session_id hold mapped edits and leave state untouched (H8)', () => {
    const before = readdirSync(join(t.root, '.claude', 'state', 'decision-wiki')).sort();
    const pre = runHook(t.root, 'pre-tool-use', preInput(t, 'src/core/ledger.ts', null));
    assert.equal(pre.status, 0, pre.stderr);
    assert.equal(hso(pre).permissionDecision, 'deny');
    assert.equal(pre.stderr, '');
    const stop = runHook(t.root, 'stop', stopInput(t, null));
    assert.equal(stop.status, 0);
    assert.equal(stop.stdout, '');
    const start = runHook(t.root, 'session-start', { cwd: t.root, source: 'startup' });
    assert.equal(hso(start).hookEventName, 'SessionStart');
    const after = readdirSync(join(t.root, '.claude', 'state', 'decision-wiki')).sort();
    assert.deepEqual(after, before);
    assert.ok(!after.includes('unknown.json'));
  });

  it('PreToolUse with broken config holds the change without saving a delivery', () => {
    const broken = makeRepo();
    try {
      writeFileSync(join(broken.root, '.claude', 'decision-wiki.json'), '{ not json');
      const r = runHook(broken.root, 'pre-tool-use', preInput(broken, 'src/core/a.ts'));
      assert.equal(r.status, 0);
      assert.equal(hso(r).permissionDecision, 'deny');
      assert.equal(existsSync(stateFile(broken, SESSION)), false);
    } finally {
      broken.cleanup();
    }
  });

  it('hook with malformed stdin allows and exits 0', () => {
    const r = spawnSync('node', [CLI, 'hook', 'stop'], { cwd: t.root, input: '{{{', encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('Stop blocks once for a gated module with no new record, then passes (H3)', () => {
    const first = runHook(t.root, 'stop', stopInput(t));
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.json?.decision, 'block');
    assert.equal(first.json?.hookSpecificOutput, undefined);
    assert.deepEqual(readState(t, SESSION).stopBlockedFor, ['core']);

    const second = runHook(t.root, 'stop', stopInput(t));
    assert.equal(second.status, 0);
    assert.equal(second.stdout, '');
  });

  it('Stop passes when a record carrying this session id exists, even if its id was in the snapshot (H1)', () => {
    const s = 'sess-with-record';
    runHook(t.root, 'session-start', { session_id: s, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/ledger.ts', s);
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).json?.decision, 'block');

    const s2 = 'sess-with-record-2';
    runHook(t.root, 'session-start', { session_id: s2, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/ledger.ts', s2);
    addRecord(t, { id: 'D-0003', modules: ['core'], session: s2 });
    // Pin the snapshot to include D-0003 so only the session field can make it count as new.
    const p = stateFile(t, s2);
    const st = JSON.parse(readFileSync(p, 'utf8'));
    st.knownIds = ['D-0001', 'D-0002', 'D-0003'];
    writeFileSync(p, JSON.stringify(st));
    const passed = runHook(t.root, 'stop', stopInput(t, s2));
    assert.equal(passed.status, 0, passed.stderr);
    assert.equal(passed.stdout, '');
  });

  it('Stop counts a record as new by id absent from knownIds, ignoring file times (H1)', () => {
    const s = 'sess-old-mtime';
    runHook(t.root, 'session-start', { session_id: s, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/ledger.ts', s);
    addRecord(t, { id: 'D-0004', modules: ['core'] }); // no session field
    const rec = join(t.root, 'decisions', 'D-0004.md');
    const longAgo = new Date('2000-01-01T00:00:00Z');
    utimesSync(rec, longAgo, longAgo); // an mtime-based rule would miss it
    const r = runHook(t.root, 'stop', stopInput(t, s));
    assert.equal(r.stdout, '', r.stdout);
    // and a record that was in the snapshot never counts, however fresh its mtime
    const s3 = 'sess-fresh-mtime';
    runHook(t.root, 'session-start', { session_id: s3, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/ledger.ts', s3);
    const now = new Date();
    utimesSync(rec, now, now);
    assert.equal(runHook(t.root, 'stop', stopInput(t, s3)).json?.decision, 'block');
  });

  it('Stop never blocks for ungated modules', () => {
    const s = 'sess-ungated';
    runHook(t.root, 'session-start', { session_id: s, cwd: t.root, source: 'startup' });
    touch(t, 'src/cli.ts', s);
    const r = runHook(t.root, 'stop', stopInput(t, s));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('unknown hook event allows and exits 0', () => {
    const r = spawnSync('node', [CLI, 'hook', 'bogus'], { cwd: t.root, input: '{}', encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});

describe('Stop per-module coverage (H3)', () => {
  let t: TempRepo;
  before(() => {
    t = makeRepo(TWO_GATED);
    seed(t, [{ id: 'D-0001', modules: ['core'] }]);
  });
  after(() => t.cleanup());

  it('a decision mapped to an unrelated module does not clear the block', () => {
    const s = 'sess-unrelated';
    runHook(t.root, 'session-start', { session_id: s, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/a.ts', s);
    addRecord(t, { id: 'D-0002', modules: ['cli'], session: s });
    const r = runHook(t.root, 'stop', stopInput(t, s));
    assert.equal(r.json?.decision, 'block');
    assert.deepEqual(readState(t, s).stopBlockedFor, ['core']);
  });

  it('touching a second gated module after a block blocks again once, and a covering record clears it', () => {
    const s = 'sess-two-modules';
    runHook(t.root, 'session-start', { session_id: s, cwd: t.root, source: 'startup' });
    touch(t, 'src/core/a.ts', s);
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).json?.decision, 'block');
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).stdout, '');
    assert.deepEqual(readState(t, s).stopBlockedFor, ['core']);

    touch(t, 'hooks/hooks.json', s);
    const again = runHook(t.root, 'stop', stopInput(t, s));
    assert.equal(again.json?.decision, 'block');
    assert.deepEqual(readState(t, s).stopBlockedFor, ['core', 'hooks']);
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).stdout, '');

    // One record covering both modules clears everything; a partial one is still a pass
    // for the one-shot rule (already blocked for the remainder).
    addRecord(t, { id: 'D-0003', modules: ['core', 'hooks'], session: s });
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).stdout, '');
    // A third gated touch would block again: nothing new is uncovered after the record,
    // so a fresh touch of an already-covered module stays silent.
    touch(t, 'src/core/b.ts', s);
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).stdout, '');
  });

  it('a "*" record covers every gated module', () => {
    const s = 'sess-global';
    touch(t, 'src/core/a.ts', s);
    touch(t, 'hooks/hooks.json', s);
    addRecord(t, { id: 'D-0004', modules: ['*'], session: s });
    assert.equal(runHook(t.root, 'stop', stopInput(t, s)).stdout, '');
  });
});

describe('concurrent state writes (H4)', () => {
  it('six concurrent PreToolUse hooks for distinct files all land in touched', async () => {
    const t = makeRepo();
    try {
      seed(t, [{ id: 'D-0001', modules: ['core'] }]);
      const s = 'sess-concurrent';
      const first = runHook(t.root, 'pre-tool-use', preInput(t, 'src/core/f0.ts', s));
      assert.equal(hso(first).permissionDecision, 'deny');
      const files = Array.from({ length: 6 }, (_, i) => `src/core/f${i}.ts`);
      const runs = files.map(
        (rel) =>
          new Promise<{ code: number | null; out: string; err: string }>((resolvePromise) => {
            const child = spawn('node', [CLI, 'hook', 'pre-tool-use'], { cwd: t.root });
            let out = '';
            let err = '';
            child.stdout.on('data', (d) => (out += String(d)));
            child.stderr.on('data', (d) => (err += String(d)));
            child.on('close', (code) => resolvePromise({ code, out, err }));
            child.stdin.end(JSON.stringify(preInput(t, rel, s)));
          }),
      );
      const results = await Promise.all(runs);
      for (const r of results) {
        assert.equal(r.code, 0, r.err);
        assert.equal(r.out, '');
        assert.equal(r.err, '');
      }
      const state = readState(t, s);
      assert.deepEqual([...(state.touched as string[])].sort(), files.sort());
      assert.deepEqual(state.surfaced, ['core']);
      assert.deepEqual(state.knownIds, ['D-0001']);
      // The shared SQLite writer mutex is durable. No journals or temporary locks should remain.
      const leftovers = readdirSync(join(t.root, '.claude', 'state', 'decision-wiki')).filter((n) => !n.endsWith('.json') && n !== 'writer.sqlite');
      assert.deepEqual(leftovers, [], 'no temp files or lock dirs left behind');
    } finally {
      t.cleanup();
    }
  });
});

describe('cli exit codes', () => {
  it('usage errors exit 2, command failures exit 1', () => {
    const t = makeRepo();
    try {
      const usage = spawnSync('node', [CLI, 'decide', '--rationale', 'r'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(usage.status, 2);
      const noModule = spawnSync('node', [CLI, 'decide', '--statement', 's', '--rationale', 'r'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(noModule.status, 2);
      assert.deepEqual(loadLedger(t.repo).records, []);
      const unknown = spawnSync('node', [CLI, 'frobnicate'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(unknown.status, 2);
      const fail = spawnSync('node', [CLI, 'decide', '--statement', 's', '--rationale', 'r', '--module', 'nope'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(fail.status, 1, 'H6: unknown module is a command failure');
      assert.equal(loadLedger(t.repo).records.length, 0);
      const noConfig = spawnSync('node', [CLI, 'generate'], { cwd: tmpdir(), encoding: 'utf8' });
      assert.equal(noConfig.status, 1);
    } finally {
      t.cleanup();
    }
  });

  it('decide stamps files from session state, accepts @path text, and writes millisecond dates (H10)', () => {
    const t = makeRepo();
    try {
      const s = 'sess-decide';
      touch(t, 'src/core/ledger.ts', s);
      t.write('rationale.txt', 'Read from a file.\n');
      const r = spawnSync(
        'node',
        [CLI, 'decide', '--statement', 'Stamp files', '--rationale', '@rationale.txt', '--module', 'core', '--session', s, '--provisional'],
        { cwd: t.root, encoding: 'utf8' },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), 'D-0001');
      const record = loadLedger(t.repo).byId.get('D-0001')!;
      assert.deepEqual(record.files, ['src/core/ledger.ts']);
      assert.equal(record.session, s);
      assert.equal(record.provisional, true);
      assert.equal(record.date, new Date(record.date).toISOString());
      assert.equal(record.sections.Rationale, 'Read from a file.');
      assert.ok(existsSync(join(t.root, 'docs', 'wiki', 'core.md')));
      const lint = spawnSync('node', [CLI, 'lint', '--strict'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(lint.status, 0, lint.stdout);
    } finally {
      t.cleanup();
    }
  });

  it('decide --session with no --module infers modules from touched files; nothing inferable is a usage error (H7)', () => {
    const t = makeRepo();
    try {
      const s = 'sess-infer';
      touch(t, 'src/core/ledger.ts', s);
      touch(t, 'src/cli.ts', s);
      const r = spawnSync('node', [CLI, 'decide', '--statement', 'Inferred', '--rationale', 'r', '--session', s], { cwd: t.root, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(loadLedger(t.repo).byId.get('D-0001')!.modules, ['core', 'cli']);
      const empty = spawnSync('node', [CLI, 'decide', '--statement', 'Nothing', '--rationale', 'r', '--session', 'sess-never'], { cwd: t.root, encoding: 'utf8' });
      assert.equal(empty.status, 2);
      assert.equal(existsSync(join(t.root, 'decisions', 'D-0002.md')), false);
    } finally {
      t.cleanup();
    }
  });
});
