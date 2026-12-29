import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, makeRepo, seed, runClaudeHook as runHook } from './helpers.ts';

// Behaviors that follow from how Claude Code delivers context: a rebuilt context (compact, clear)
// loses injected pages; parallel first-touch edits run their hooks concurrently; subagents share
// the parent's session id but not its context.

type Run = { status: number | null; stdout: string; json: Record<string, unknown> | null };

function isDeny(r: Run): boolean {
  return (r.json?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision === 'deny';
}
function pre(cwd: string, session: string, file: string, extra: Record<string, unknown> = {}): Run {
  return runHook(cwd, 'pre-tool-use', { session_id: session, cwd, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(cwd, file) }, ...extra });
}
function start(cwd: string, session: string, kind: string): Run {
  return runHook(cwd, 'session-start', { session_id: session, cwd, hook_event_name: 'SessionStart', session_start_kind: kind });
}
function stateOf(root: string, session: string): { surfaced: string[]; touched: string[]; stopBlockedFor: string[] } {
  return JSON.parse(readFileSync(join(root, '.claude', 'state', 'decision-wiki', `${session}.json`), 'utf8'));
}

describe('context rebuild (compact, clear) forgets surfaced pages', () => {
  const t = makeRepo();
  after(() => t.cleanup());
  seed(t, [{ id: 'D-0001', modules: ['core'] }]);
  spawnSync('node', [CLI, 'generate'], { cwd: t.root });
  t.write('src/core/a.ts', 'export {};\n');

  it('after compact the next edit in a surfaced module is denied again; touched survives', () => {
    const s = 'ctx-compact';
    start(t.root, s, 'startup');
    assert.ok(isDeny(pre(t.root, s, 'src/core/a.ts')), 'first touch denies');
    assert.ok(!isDeny(pre(t.root, s, 'src/core/a.ts')), 'retry allowed');
    assert.deepEqual(stateOf(t.root, s).surfaced, ['core']);
    start(t.root, s, 'compact');
    const st = stateOf(t.root, s);
    assert.deepEqual(st.surfaced, []);
    assert.deepEqual(st.touched, ['src/core/a.ts']);
    assert.ok(isDeny(pre(t.root, s, 'src/core/a.ts')), 'denied again after compact');
  });

  it('clear also resets; resume and fork keep surfaced', () => {
    for (const [kind, expectReset] of [['resume', false], ['fork', false], ['clear', true]] as const) {
      const s = `ctx-${kind}`;
      start(t.root, s, 'startup');
      pre(t.root, s, 'src/core/a.ts');
      start(t.root, s, kind);
      assert.deepEqual(stateOf(t.root, s).surfaced, expectReset ? [] : ['core'], kind);
    }
  });
});

describe('parallel first-touch edits inject the page exactly once', () => {
  const t = makeRepo();
  after(() => t.cleanup());
  seed(t, [{ id: 'D-0001', modules: ['core'] }]);
  spawnSync('node', [CLI, 'generate'], { cwd: t.root });

  it('all six first touches wait for the batch, then every retry can run', async () => {
    const s = 'ctx-race';
    const files = [1, 2, 3, 4, 5, 6].map((i) => `src/core/p${i}.ts`);
    for (const f of files) t.write(f, 'export {};\n');
    const runs = await Promise.all(
      files.map(
        (f, index) =>
          new Promise<Run>((resolve) => {
            const child = spawn('node', [CLI, 'hook', 'pre-tool-use'], { cwd: t.root });
            let out = '';
            child.stdout.on('data', (d) => (out += d));
            child.on('close', (status) => resolve({ status, stdout: out, json: out.trim() === '' ? null : JSON.parse(out) }));
            child.stdin.end(JSON.stringify({ session_id: s, tool_use_id: 'call-' + index, cwd: t.root, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(t.root, f) } }));
          }),
      ),
    );
    assert.ok(runs.every((r) => r.status === 0), 'all exit 0');
    assert.ok(runs.every(isDeny));
    const st = stateOf(t.root, s);
    assert.deepEqual(st.surfaced, []);
    assert.deepEqual(st.touched, []);
    const calls = runs.map((r, i) => ({ tool_use_id: 'call-' + i,
      tool_response: (r.json!.hookSpecificOutput as {permissionDecisionReason: string}).permissionDecisionReason }));
    runHook(t.root, 'post-tool-batch', { session_id: s, cwd: t.root, tool_calls: calls });
    assert.deepEqual(stateOf(t.root, s).surfaced, ['core']);
    for (const f of files) assert.equal(pre(t.root, s, f).stdout, '');
    assert.deepEqual(stateOf(t.root, s).touched, files);
    const leftovers = readdirSync(join(t.root, '.claude', 'state', 'decision-wiki')).filter((n) => n.includes('.tmp') || n.endsWith('.lock'));
    assert.deepEqual(leftovers, []);
  });
});

describe('subagents get their own injection but share the gate', () => {
  const t = makeRepo();
  after(() => t.cleanup());
  seed(t, [{ id: 'D-0001', modules: ['core'] }]);
  spawnSync('node', [CLI, 'generate'], { cwd: t.root });
  t.write('src/core/a.ts', 'export {};\n');
  t.write('src/core/b.ts', 'export {};\n');

  it('parent and subagent are each denied once; touched is shared; parent Stop blocks', () => {
    const s = 'ctx-sub';
    start(t.root, s, 'startup');
    const sub = { agent_id: 'a1b2c3', agent_type: 'claude' };
    assert.ok(isDeny(pre(t.root, s, 'src/core/a.ts', sub)), 'subagent first touch denied');
    assert.ok(!isDeny(pre(t.root, s, 'src/core/a.ts', sub)), 'subagent retry allowed');
    assert.ok(isDeny(pre(t.root, s, 'src/core/b.ts')), 'parent still gets its own page');
    assert.ok(!isDeny(pre(t.root, s, 'src/core/b.ts')), 'parent retry allowed');
    const st = stateOf(t.root, s);
    assert.deepEqual([...st.surfaced].sort(), ['a1b2c3/core', 'core']);
    assert.deepEqual([...st.touched].sort(), ['src/core/a.ts', 'src/core/b.ts']);
    const stop = runHook(t.root, 'stop', { session_id: s, cwd: t.root, hook_event_name: 'Stop' });
    assert.equal(stop.json?.decision, 'block');
    assert.ok(existsSync(join(t.root, '.claude', 'state', 'decision-wiki', `${s}.json`)));
  });
});
