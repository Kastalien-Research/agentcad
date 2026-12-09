#!/usr/bin/env node
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { evaluate, MAX_PROMPT_BYTES } from '../../soft/evaluate.mjs';
import { verifyPin } from './source.mjs';

const verifierRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const usage = 'node graders/rfc0002/official/soft.mjs --verifier SHA --release-dir /reviewer/evidence/RUN-ID --episode NAME [--primary claude|codex|other] [--judge claude|codex] [--model MODEL]';
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// The reviewer supplies one inspected packet in the release evidence tree.
// Read every text artifact in it and retain exactly which bytes reached the judge.
export async function readEpisode(directory, episode) {
  assert.match(episode, identifier, 'invalid episode name');
  const folder = join(await realpath(directory), 'episodes', episode);
  assert.equal(await realpath(folder), folder, 'episode directory must be inside the reviewer run');
  const entries = await readdir(folder, {withFileTypes: true});
  const artifacts = [];
  let remaining = MAX_PROMPT_BYTES;
  for (const file of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.(md|txt|json|ndjson)$/.exec(file.name);
    assert.ok(match && file.isFile(), 'packet entry must be a regular UTF-8 text artifact: ' + file.name);
    const handle = await open(join(folder, file.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      assert.ok(info.isFile() && info.size <= remaining, 'packet exceeds the grader input budget');
      const bytes = await handle.readFile();
      remaining -= bytes.length;
      assert.ok(remaining >= 0 && !bytes.includes(0), 'expected bounded UTF-8 artifact');
      artifacts.push({id: match[1], content: new TextDecoder('utf-8', {fatal: true}).decode(bytes)});
    } finally { await handle.close(); }
  }
  assert.ok(artifacts.length, 'empty episode packet');
  return artifacts;
}

async function main() {
  const {values} = parseArgs({options: {
    verifier: {type: 'string'}, 'release-dir': {type: 'string'}, episode: {type: 'string'},
    primary: {type: 'string'}, judge: {type: 'string'}, model: {type: 'string'}, help: {type: 'boolean'},
  }});
  if (values.help) { console.log(usage); return; }
  await verifyPin(verifierRoot, values.verifier);
  assert.ok(values['release-dir'] && isAbsolute(values['release-dir']), usage);
  const dir = await realpath(values['release-dir']);
  const owner = await stat(dir);
  assert.ok(owner.uid === process.getuid() && !(owner.mode & 0o077), 'expected a private reviewer-owned release run');
  const hard = JSON.parse(await readFile(join(dir, 'report.json')));
  assert.equal(hard.verifierRevision, values.verifier, 'hard run used a different verifier');
  assert.equal(hard.runId, basename(dir), 'release run ID mismatch');
  assert.match(hard.revision, /^[0-9a-f]{40}$/, 'missing candidate revision');
  const artifacts = await readEpisode(dir, values.episode);
  const rubric = JSON.parse(await readFile(join(verifierRoot, 'graders/soft/rubrics/rfc0002-build-quality.json')));
  const result = await evaluate({rubric, artifacts, primary: values.primary, judge: values.judge, model: values.model,
    candidate: hard.revision + ' ' + values.episode});
  const parent = join(dir, 'soft');
  await mkdir(parent, {recursive: true, mode: 0o700});
  assert.equal(await realpath(parent), parent, 'unexpected soft report location');
  const report = join(parent, result.runId + '.json');
  await writeFile(report, JSON.stringify({...result, candidateRevision: hard.revision, verifierRevision: values.verifier,
    releaseRunId: hard.runId, episode: values.episode}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  console.log(report);
  if (result.status !== 'graded') process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
