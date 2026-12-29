import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { checkCombination } from '../../../scripts/check-combination.mjs';
import { createPair } from '../../../scripts/fixtures/combination.mjs';

function setup() {
  const p = createPair();
  onTestFinished(p.close);
  return p;
}

it('checks the exact commits twice without touching a dirty worktree, refs, object database or staging area', () => {
  const p = setup();
  p.write('cart.mjs', 'local changes');
  p.git('add', 'cart.mjs');
  p.write('warehouse.mjs', 'other changes');
  p.write('extra', 'untracked');
  const snapshot = () => [
    p.git('show-ref'), p.git('status', '--porcelain'), p.git('ls-files', '--stage'),
    p.git('count-objects'), p.git('worktree', 'list', '--porcelain'),
    ...['cart.mjs', 'warehouse.mjs', 'extra'].map(name => readFileSync(join(p.cwd, name), 'utf8')),
  ];
  const before = snapshot();
  const cli = spawnSync(process.execPath, [
    resolve('scripts/check-combination.mjs'), 'warehouse', 'cart', '--check', p.check,
  ], { cwd: p.cwd, encoding: 'utf8' });
  expect(cli.status).toBe(1);
  const result = JSON.parse(cli.stdout);
  expect(result).toMatchObject({
    outcome: 'combination-failed',
    commits: { base: p.base, left: p.left, right: p.right },
    runs: { base: ['pass', 'pass'], left: ['pass', 'pass'], right: ['pass', 'pass'], combined: ['fail', 'fail'] },
  });
  expect(result.trees.combined).not.toBe(result.trees.left);
  expect(snapshot()).toEqual(before);
}, 20_000);

it('finds no witnessed failure when the reader repairs precision in a new commit', () => {
  const p = setup();
  const repaired = p.repair();
  const result = checkCombination(p.options);
  expect(result).toMatchObject({ outcome: 'no-failure-observed', commits: { left: p.left, right: repaired } });
  expect(Object.values(result.runs).flat()).toEqual(Array(8).fill('pass'));
}, 20_000);

it('separates an actual textual conflict from a semantic conflict and skips the checker', () => {
  const p = setup();
  p.write('warehouse.mjs', 'export const amount = 6;');
  p.commit('Change the same line');
  const marker = join(p.root, 'ran');
  writeFileSync(p.check, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "ran");');
  expect(checkCombination(p.options)).toMatchObject({ outcome: 'merge-conflict', runs: {}, conflicts: ['warehouse.mjs'] });
  expect(existsSync(marker)).toBe(false);
});

it.each([
  ['baseline-failed', 'console.log("fail")'],
  ['individual-failed', 'import fs from "node:fs"; console.log(fs.readFileSync("cart.mjs","utf8").includes("toFixed") ? "fail" : "pass");'],
  ['check-error', 'throw new Error("private message must stay local")'],
  ['check-error', 'console.log("pass");process.exitCode = 1'],
  ['check-error', 'console.log("anything else")'],
  ['check-error', 'console.log("z".repeat(75000))'],
])('classifies %s without sharing checker stdout or stderr', (outcome, body) => {
  const p = setup();
  writeFileSync(p.check, body);
  const result = checkCombination(p.options);
  expect(result.outcome).toBe(outcome);
  expect(JSON.stringify(result)).not.toContain('private message');
  expect(JSON.stringify(result).length).toBeLessThan(2000);
}, 20_000);

it('bounds a stuck check and preserves the distinction from a negative result', () => {
  const p = setup();
  writeFileSync(p.check, 'setInterval(() => {}, 2000)');
  const result = checkCombination({ ...p.options, timeout: 100 });
  expect(result.outcome).toBe('check-error');
  expect(result.runs.combined).toEqual(['timeout', 'timeout']);
}, 20_000);

it('reports inconsistent outcomes even when one run would otherwise qualify', () => {
  const p = setup();
  const marker = join(p.root, 'first');
  writeFileSync(p.check, 'import fs from "node:fs"; const marker=' + JSON.stringify(marker) +
    ';console.log(fs.existsSync(marker) ? "pass" : "fail"); fs.writeFileSync(marker,"done");');
  expect(checkCombination(p.options).outcome).toBe('inconsistent');
}, 20_000);

it('discards evidence when either a named branch or the supplied checker changes mid-run', () => {
  const p = setup();
  const edit = 'import fs from "node:fs";fs.writeFileSync(' + JSON.stringify(p.check) + ', "changed");console.log("pass");';
  writeFileSync(p.check, edit);
  const result = checkCombination(p.options);
  expect(result.outcome).toBe('stale');
  expect(Object.values(result.runs).flat()).toEqual(Array(8).fill('pass'));
  writeFileSync(p.check, 'import {execFileSync} from "node:child_process";execFileSync("git", ["-C",' +
    JSON.stringify(p.cwd) + ',"update-ref","refs/heads/warehouse",' + JSON.stringify(p.base) + ']);console.log("pass");');
  const moved = checkCombination(p.options);
  expect(moved.outcome).toBe('stale');
  expect(moved.commits.left).toBe(p.left);
  expect(p.git('rev-parse', 'warehouse')).toBe(p.base);
}, 20_000);

it('rejects an absent, option-like or non-divergent revision without running a check', () => {
  const p = setup();
  for (const left of ['missing', '--help', 'base', 'cart']) {
    expect(checkCombination({ ...p.options, left })).toMatchObject({ outcome: 'inconclusive', runs: {} });
  }
});
