import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { formatImporters, importersOf } from '../src/core/deps.ts';
import { CLI, makeRepo, seed } from './helpers.ts';

describe('importers of the touched file', () => {
  const t = makeRepo({
    core: { globs: ['src/core/**'], why: 'core', gate: true },
    cli: { globs: ['src/cli.ts', 'src/report/**'], why: 'entry', gate: false },
  });
  after(() => t.cleanup());
  t.write('src/core/util.ts', 'export const u = 1;\n');
  t.write('src/core/index.ts', "export * from './util.ts';\n");
  t.write('src/cli.ts', "import { u } from './core/util.ts';\nconsole.log(u);\n");
  t.write('src/report/a.ts', "const x = require('../core/util');\n");
  t.write('src/report/b.ts', "import '../core';\n"); // resolves to src/core/index.ts, not util
  t.write('src/report/c.ts', "import { z } from 'left-pad';\n"); // bare specifier, ignored
  t.write('scripts/unmapped.ts', "import { u } from '../src/core/util.ts';\n"); // not in any module
  t.write('node_modules/dep/index.ts', "import '../../src/core/util.ts';\n"); // skipped dir

  it('resolves relative specifiers with and without extensions, only within mapped modules', () => {
    const imps = importersOf(t.repo, 'src/core/util.ts');
    assert.deepEqual(imps, [
      { file: 'src/cli.ts', modules: ['cli'] },
      { file: 'src/core/index.ts', modules: ['core'] },
      { file: 'src/report/a.ts', modules: ['cli'] },
    ]);
  });

  it('index resolution: importing a directory means its index file', () => {
    const imps = importersOf(t.repo, 'src/core/index.ts');
    assert.deepEqual(imps.map((i) => i.file), ['src/report/b.ts']);
  });

  it('an empty set of importers adds no dependencies', () => {
    assert.equal(formatImporters('x.ts', []), '');
  });

  it('the first change supplies every mapped importer with its module', () => {
    seed(t, [{ id: 'D-0001', modules: ['core'] }]);
    const input = { session_id: 'deps-1', tool_use_id: 'call-1', cwd: t.root, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(t.root, 'src/core/util.ts') } };
    const r = spawnSync('node', [CLI, 'hook', 'pre-tool-use'], { cwd: t.root, input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason as string;
    const delivered = [...reason.matchAll(/([\w./-]+) \(\[\[([\w-]+)\]\]\)/g)]
      .map(([, file, module]) => ({ file, modules: [module] }));
    assert.deepEqual(delivered, importersOf(t.repo, 'src/core/util.ts'));
  });
});
