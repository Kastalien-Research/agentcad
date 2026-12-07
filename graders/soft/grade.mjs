#!/usr/bin/env node
import { access, mkdir, open, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluate, MAX_PROMPT_BYTES } from './evaluate.mjs';

const usage = `Usage: node graders/soft/grade.mjs --rubric FILE --artifact ID=FILE [--artifact ID=FILE ...]
  --primary claude|codex|other   Implementation agent (default: other)
  --judge claude|codex           Override automatic judge selection
  --model MODEL                  Override the selected CLI's model
  --candidate LABEL              Identify the revision, build or experiment
  --timeout-ms N                 Judge deadline in milliseconds (default: 180000)
  --evidence-dir DIR             Report parent (default: .tmp-hubdata/soft)
  --help                         Show usage`;

async function readText(path, budget) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Expected a regular file: ' + path);
    if (stat.size > budget) throw new Error('Evaluation inputs exceed 128 KiB');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of file.createReadStream({autoClose: false})) {
      bytes += chunk.length;
      if (bytes > budget) throw new Error('Evaluation inputs exceed 128 KiB');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks, bytes);
    if (buffer.includes(0)) throw new Error('Expected UTF-8 text: ' + path);
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(buffer);
  } finally {
    await file.close();
  }
}

async function main() {
  const {values} = parseArgs({options: {
    rubric: {type: 'string'}, artifact: {type: 'string', multiple: true},
    primary: {type: 'string'}, judge: {type: 'string'}, model: {type: 'string'}, candidate: {type: 'string'},
    'timeout-ms': {type: 'string'}, 'evidence-dir': {type: 'string'}, help: {type: 'boolean'},
  }});
  if (values.help) { console.log(usage); return; }
  if (!values.rubric || !values.artifact?.length) throw new Error(usage);
  const rubric = JSON.parse((await readText(values.rubric, MAX_PROMPT_BYTES)).replace(/^\uFEFF/, ''));
  const artifacts = [];
  let budget = MAX_PROMPT_BYTES;
  for (const entry of values.artifact) {
    const separator = entry.indexOf('=');
    if (separator < 1 || separator === entry.length - 1) throw new Error('--artifact expects ID=FILE');
    const content = await readText(entry.slice(separator + 1), budget);
    budget -= Buffer.byteLength(content);
    artifacts.push({id: entry.slice(0, separator), content});
  }
  const parent = resolve(values['evidence-dir'] ?? '.tmp-hubdata/soft');
  await mkdir(parent, {recursive: true, mode: 0o700});
  await access(parent, constants.W_OK);
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Grading interrupted'));
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  try {
    const report = await evaluate({rubric, artifacts, candidate: values.candidate, primary: values.primary,
      judge: values.judge, model: values.model,
      timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
    }, {signal: controller.signal});
    const directory = join(parent, report.runId);
    await mkdir(directory, {mode: 0o700});
    const path = join(directory, 'report.json');
    const pending = join(directory, 'report.tmp');
    await writeFile(pending, JSON.stringify(report, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(pending, path);
    console.log(path);
    if (report.status === 'error') {
      console.error(report.error.message);
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
  }
}

main().catch(error => {
  console.error(error.message ?? error);
  process.exitCode = 1;
});
