import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from './evaluate.mjs';

const anchors = {weak: 'Misleading', mixed: 'Partly explained', strong: 'Clear'};
const rubric = {id: 'tutorial', version: '1', criteria: [
  {id: 'clarity', question: 'Can a beginner follow it?', anchors},
  {id: 'recovery', question: 'Can the reader recover from an error?', anchors},
]};
const artifacts = [{id: 'guide', content: 'Choose the input file. Click Run.'}];
const scored = {criterion: 'clarity', rating: 'strong', rationale: 'Names the concrete action.',
  citations: [{artifact: 'guide', quote: 'Click Run.'}]};
const abstained = {criterion: 'recovery', rating: 'insufficient_evidence',
  rationale: 'The error handling section was not supplied.', citations: []};
const reply = results => ({judgment: {results}, model: 'observed-test-model', cliVersion: 'test-version'});
const run = (results, changes = {}) => evaluate({rubric, artifacts, ...changes},
  {invokeJudge: async () => reply(results)});

test('routes independently of candidate authorship in the evidence and honors explicit overrides', async () => {
  const cases = [
    ['claude', undefined, 'codex'], ['codex', undefined, 'claude'], ['other', undefined, 'codex'],
    ['other', 'claude', 'claude'], ['codex', 'codex', 'codex'],
  ];
  for (const [primary, judge, expected] of cases) {
    const report = await evaluate({rubric, artifacts, primary, judge, model: 'requested-test-model'}, {
      invokeJudge: async ({provider, model, prompt, schema}) => {
        assert.equal(provider, expected);
        assert.equal(model, 'requested-test-model');
        assert.ok(prompt.includes(JSON.stringify({rubric, artifacts})));
        assert.equal(schema.additionalProperties, false);
        return reply([abstained, scored]);
      },
    });
    assert.equal(report.status, 'graded');
    assert.deepEqual(report.results, [scored, abstained]);
    assert.equal(report.judge.model, 'observed-test-model');
    assert.equal(report.judge.selection, judge ? 'explicit' : 'automatic');
  }
});

test('content and rubric digests identify what was graded across repeated runs', async () => {
  const one = await run([scored, abstained]);
  const two = await run([scored, abstained], {artifacts: [{id: 'guide', content: 'Click Run.'}]});
  assert.notEqual(one.runId, two.runId);
  assert.equal(one.rubricSha256, two.rubricSha256);
  assert.notEqual(one.artifacts[0].sha256, two.artifacts[0].sha256);
  assert.notEqual(one.promptSha256, two.promptSha256);
});

test('rejects missing, duplicated, unexpected, and unsupported judgments as errors', async () => {
  for (const results of [
    [], [scored, scored], [scored, {...abstained, criterion: 'fiction'}],
    [scored, {...abstained, rating: 'weak'}], [abstained, {...scored, rationale: ' '}],
    [abstained, {...scored, rating: 'release'}],
    ...[{artifact: 'guide', quote: 'Invented.'}, {artifact: 'unknown', quote: 'Click Run.'},
      {artifact: 'guide', quote: ' '}].map(citation => [abstained, {...scored, citations: [citation]}]),
  ]) {
    const report = await run(results);
    assert.equal(report.status, 'error');
    assert.equal(report.error.stage, 'judgment');
    assert.ok(!Object.hasOwn(report, 'results'));
  }
});

test('missing evidence can produce a completed review with all axes unassessable', async () => {
  const report = await run([{...abstained, criterion: 'clarity'}, abstained], {artifacts: [{id:'guide', content:''}]});
  assert.equal(report.status, 'graded');
  assert.ok(report.results.every(r => r.rating === 'insufficient_evidence'));
});

test('invalid or oversized input never starts a judge', async () => {
  let calls = 0;
  const invokeJudge = async () => { calls++; return reply([]); };
  for (const changes of [{primary: 'typo'}, {judge:'unknown'}, {timeoutMs:0},
    {artifacts:[]}, {artifacts:[artifacts[0], artifacts[0]]}, {artifacts:[{id:'doc',content:'x'.repeat(131072)}]},
    {rubric:{...rubric, criteria:[rubric.criteria[0],rubric.criteria[0]]}},
  ]) await assert.rejects(evaluate({rubric, artifacts, ...changes}, {invokeJudge}));
  assert.equal(calls, 0);
});

test('a provider failure or cancellation produces an error report without ratings', async () => {
  for (const options of [{invokeJudge: async () => { throw new Error('Login required'); }},
    {signal: AbortSignal.abort(new Error('Cancelled')), invokeJudge: async () => assert.fail('unexpected call')},
  ]) {
    const report = await evaluate({rubric, artifacts}, options);
    assert.equal(report.status, 'error');
    assert.equal(report.error.stage, 'provider');
    assert.ok(!Object.hasOwn(report, 'results'));
  }
});

test('an integration that resolves after cancellation cannot publish ratings', async () => {
  const controller = new AbortController();
  const report = await evaluate({rubric, artifacts}, {signal: controller.signal, invokeJudge: async () => {
    controller.abort(new Error('Review cancelled'));
    return reply([scored, abstained]);
  }});
  assert.equal(report.status, 'error');
  assert.equal(report.error.message, 'Review cancelled');
  assert.ok(!Object.hasOwn(report, 'results'));
});
