import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { joinFrames, verifyContext } from '../grading/context.ts';
import { runHook } from '../src/core/hooks.ts';
import type { HookInput } from '../src/core/hooks.ts';
import { readState } from '../src/core/state.ts';
import { changePaths } from '../src/core/targets.ts';
import { CLI, makeRepo, seed } from './helpers.ts';

const shared = { id: 'D-0001', modules: ['core', 'cli'], statement: 'First line.\nSecond line.', rationale: 'A specific reason.', reversal: 'A specific condition.' };
const global = { id: 'D-0002', modules: ['*'], statement: 'Global.', rationale: 'Common infrastructure.', reversal: 'A move.' };
const local = { id: 'D-0003', modules: ['cli'], statement: 'Only cli.', rationale: 'CLI.', reversal: 'New terminal.' };
function fixture() {
  const t = makeRepo();
  seed(t, [shared, global, local]);
  const identity = { cwd: t.root, session_id: 'session' };
  const state = () => readState(t.repo, identity.session_id, new Date())!;
  const pre = (tool_use_id: string, override: HookInput = {}) => {
    const result = runHook('pre-tool-use', { ...identity, tool_name: 'Edit', tool_use_id,
      tool_input: { file_path: 'src/core/a.ts' }, ...override });
    return result?.hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string; additionalContext?: string } | undefined;
  };
  const batch = (id: string, result: string, agent_id?: string) => runHook('post-tool-batch',
    { ...identity, agent_id, tool_calls: [{ tool_use_id: id, tool_response: result }] });
  return { ...t, identity, state, pre, batch };
}

it('requires the right call, agent and exact payload even if the damaged result has the same length', t => {
  const f = fixture();
  t.after(f.cleanup);
  const reply = f.pre('first')!;
  verifyContext(reply.permissionDecisionReason, [shared, global]);
  assert.equal(reply.permissionDecision, 'deny');
  f.batch('first', reply.permissionDecisionReason, 'other');
  f.batch('unrelated', reply.permissionDecisionReason);
  assert.deepEqual(f.state().surfaced, []);
  const wrong = reply.permissionDecisionReason.replace('specific condition', 'specific CONDITION');
  assert.equal(wrong.length, reply.permissionDecisionReason.length);
  assert.notEqual(wrong, reply.permissionDecisionReason);
  f.batch('first', wrong);
  assert.deepEqual(f.state().surfaced, []);
  assert.deepEqual(f.state().touched, []);
  const second = f.pre('second')!;
  assert.equal(second.permissionDecision, 'deny');
  f.batch('second', 'Any client explanation — ' + second.permissionDecisionReason);
  assert.deepEqual(f.state().surfaced, ['core']);
  assert.equal(f.pre('third'), undefined);
  assert.deepEqual(f.state().touched, ['src/core/a.ts']);
});

it('a long Unicode record with no line breaks is fully reassembled before permission, even after a lost part', t => {
  const f = fixture();
  t.after(f.cleanup);
  const large = { ...shared, rationale: '🍏'.repeat(70_000) + 'last field' };
  seed(f, [large]);
  const frames = [];
  for (let i = 0; i < 10; i++) {
    const response = f.pre(String(i));
    if (!response) break;
    assert.equal(response.permissionDecision, 'deny');
    assert.deepEqual(f.state().touched, []);
    assert.deepEqual(f.state().surfaced, []);
    const data = response.permissionDecisionReason;
    assert.equal(data.isWellFormed(), true);
    if (i === 1) {
      f.batch(String(i), data.slice(0, -1));
      continue;
    }
    frames.push(data);
    f.batch(String(i), data);
  }
  verifyContext(joinFrames(frames), [large, global]);
  assert.deepEqual(f.state().touched, ['src/core/a.ts']);
  assert.deepEqual(f.state().deliveries, []);
});

it('Codex holds a whole patch until the same agent reaches the next model request', t => {
  const f = fixture();
  t.after(f.cleanup);
  const change = { tool_name: 'apply_patch', turn_id: 'turn', tool_input: { command: [
    '*** Begin Patch', '*** Update File: src/core/a.ts', '*** Move to: bin/b.ts', '@@', '-old', '+new',
    '*** Delete File: src/cli.ts', '*** Add File: src/core/new.ts', '+*** Delete File: unrelated.ts', '*** End Patch',
  ].join('\n') } };
  const first = f.pre('first', change)!;
  assert.equal(first.permissionDecision, 'deny');
  verifyContext(first.additionalContext!, [shared, global, local]);
  runHook('pre-model-request', { ...f.identity, turn_id: 'another' });
  runHook('pre-model-request', { ...f.identity, turn_id: 'turn', agent_id: 'other' });
  assert.equal(f.pre('sibling', change)!.permissionDecision, 'deny');
  assert.deepEqual(f.state().touched, []);
  runHook('pre-model-request', { ...f.identity, turn_id: 'turn' });
  assert.deepEqual(f.state().surfaced, ['core', 'cli']);
  assert.equal(f.pre('next', change), undefined);
  assert.deepEqual(f.state().touched, ['src/core/a.ts', 'bin/b.ts', 'src/cli.ts', 'src/core/new.ts']);
});

it('resolves literal command targets, directory moves and deletes without executing commands', t => {
  const f = fixture();
  t.after(f.cleanup);
  f.write('src/core/a b.ts', 'original');
  f.write('src/core/c.ts', 'original');
  const paths = (command: string) => changePaths(f.repo, { cwd: f.root, tool_name: 'Bash', tool_input: { command } });
  assert.deepEqual(paths('echo "rm src/cli.ts" # rm src/core/a.ts'), []);
  assert.deepEqual(paths('cd src && git rm -- "core/a b.ts" cli.ts'), ['src/core/a b.ts', 'src/cli.ts']);
  assert.deepEqual(paths("git -C src rm 'core/a b.ts'"), ['src/core/a b.ts']);
  assert.deepEqual(paths('echo data > src/core/c.ts && unlink src/cli.ts'), ['src/core/c.ts', 'src/cli.ts']);
  assert.deepEqual(paths('rm -rf src/core').sort(), ['src/core/a b.ts', 'src/core/c.ts']);
  assert.deepEqual(paths('rm -f src/core/*.ts').sort(), ['src/core/a b.ts', 'src/core/c.ts']);
  assert.deepEqual(paths('mv src/core bin/new').sort(), ['bin/new/a b.ts', 'bin/new/c.ts', 'src/core/a b.ts', 'src/core/c.ts']);
  assert.deepEqual(paths('rm docs/wiki/core.md decisions/D-0001.md'), []);
  assert.throws(() => paths('rm "$destination"'));
  assert.equal(readFileSync(join(f.root, 'src/core/c.ts'), 'utf8'), 'original');
});

it('old preview state and an unreadable ledger cannot unlock a deletion', t => {
  const f = fixture();
  t.after(f.cleanup);
  f.write('.claude/state/decision-wiki/session.json', JSON.stringify({ surfaced: ['core'], touched: ['bin/old'], knownIds: ['D-0001'] }));
  const del = { tool_name: 'Bash', tool_input: { command: 'rm src/core/a.ts' } };
  f.write('decisions/D-0004.md', 'broken');
  const r = spawnSync(process.execPath, [CLI, 'hook', 'pre-tool-use'], { cwd: f.root, encoding: 'utf8',
    input: JSON.stringify({ ...f.identity, ...del, tool_use_id: 'bad' }) });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(f.state().surfaced, []);
  assert.deepEqual(f.state().touched, ['bin/old']);
  const fixed = { ...shared, id: 'D-0004', statement: 'Recovered.' };
  seed(f, [fixed]);
  const reply = f.pre('repaired', del)!;
  verifyContext(reply.permissionDecisionReason, [shared, global, fixed]);
  f.batch('repaired', reply.permissionDecisionReason);
  assert.equal(f.pre('retry', del), undefined);
  assert.deepEqual(f.state().touched, ['bin/old', 'src/core/a.ts']);
});

it('a decision changed by a teammate before the first permitted edit requires fresh delivery', t => {
  const f = fixture();
  t.after(f.cleanup);
  const before = f.pre('first')!;
  f.batch('first', before.permissionDecisionReason);
  const replacement = { ...shared, id: 'D-0004', statement: 'Replacement.' };
  seed(f, [{ ...replacement, supersedes: 'D-0001' }]);
  const after = f.pre('next')!;
  assert.equal(after.permissionDecision, 'deny');
  verifyContext(after.permissionDecisionReason, [replacement, global]);
  assert.deepEqual(f.state().touched, []);
  f.batch('next', after.permissionDecisionReason);
  assert.equal(f.pre('retry'), undefined);
  assert.deepEqual(f.state().touched, ['src/core/a.ts']);
});
