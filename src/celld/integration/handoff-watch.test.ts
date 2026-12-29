import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { connectHub } from '../../../plugins/unicomplex-impact/hub.mjs';
import { enableProject, projectLocation } from '../../../plugins/unicomplex-impact/project.mjs';
import { McpSession } from './mcp-client.js';
import { pollUntil } from './stack.js';

// Exercise the two real plugin entry points on a private enrollment. Capture
// the Codex CLI boundary instead of queueing any user's actual thread. Claude
// monitor stdout and queue arguments are evidence of delivery to the adapter,
// not evidence of a live model turn.
it('carries a linked question and response over separate clients, stopped monitors and racing restarts', async () => {
  const origin = process.env.CELLD_IT_HUB_URL!;
  const url = origin + '/mcp/modern';
  const root = mkdtempSync(join(tmpdir(), 'uc-watches-'));
  const project = join(root, 'shop');
  const queue = join(root, 'queue.ndjson');
  const bin = join(root, 'capture.mjs');
  const plugin = resolve('plugins/unicomplex-impact');
  const sessions = { codex: randomUUID(), claude: randomUUID() };
  const monitors = new Set<ChildProcess>();
  const stop = async (child: ChildProcess) => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    monitors.delete(child);
  };
  onTestFinished(async () => {
    await Promise.all([...monitors].map(stop));
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv('UNICOMPLEX_STATE_DIR', join(root, 'state'));
  vi.stubEnv('CODEX_BIN', bin);
  vi.stubEnv('UNICOMPLEX_CODEX_BINDING', '');
  vi.stubEnv('UNICOMPLEX_CLAUDE_BINDING', '');
  mkdirSync(project);
  // This executable only records argv into a unique temporary file.
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(queue)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`, { mode: 0o700 });
  enableProject(project, url, bin);
  const read = (sql: string) => {
    const db = new DatabaseSync(projectLocation(project).file, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  type Host = keyof typeof sessions;
  const input = (host: Host) => JSON.stringify({ session_id: sessions[host], cwd: project });
  const start = (host: Host) => JSON.parse(execFileSync(process.execPath, [join(plugin, 'project.mjs'), 'join', host],
    { cwd: project, input: input(host), encoding: 'utf8', timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'] }))
    .hookSpecificOutput.additionalContext;
  const claude: string[] = [];
  const watch = (host: Host) => {
    const args = [join(plugin, 'ide-watch.mjs'), host, ...(host === 'codex' ? ['--session-hook'] : [])];
    const child = spawn(process.execPath, args, {
      cwd: project, env: { ...process.env, CLAUDE_CODE_SESSION_ID: sessions.claude },
    });
    monitors.add(child);
    child.stdout.setEncoding('utf8');
    if (host === 'claude') child.stdout.on('data', chunk => claude.push(chunk));
    child.stdin.end(host === 'codex' ? input(host) : '');
    return child;
  };
  const lines = (value: string) => value.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const queued = () => existsSync(queue) ? lines(readFileSync(queue, 'utf8')) : [];
  const received = () => lines(claude.join(''));
  const wait = (label: string, assertion: () => boolean) => pollUntil(label, 20_000, 75, async () => assertion());

  const producerContext = start('codex');
  const consumerContext = start('claude');
  const [{ workspace_id, run_id }] = read('SELECT workspace_id, run_id FROM project');
  const workspaceId = String(workspace_id);
  const rows = read('SELECT * FROM sessions ORDER BY host');
  const [recipient, producer] = rows.map(row => String(row.agent_id));
  expect(recipient).not.toBe(producer);
  expect(producerContext).toContain(producer);
  expect(consumerContext).toContain(recipient);
  expect(producerContext).toContain(workspaceId);
  expect(read('SELECT * FROM handoff_watch')).toHaveLength(2);

  const stream = new McpSession(origin);
  await stream.initialize('producer');
  const modern = connectHub(url);
  expect(await modern.preferredEvent()).toBe('handoff_ready');
  const writer = (method: string, args: object) =>
    stream.hub(method, { workspaceId, agentId: producer, ...args }) as Promise<Record<string, any>>;
  const reader = (method: string, args: object) => modern.hub(method, { workspaceId, agentId: recipient, ...args });
  const command = (id: string) => ({ id: run_id + '-' + id, teamRunId: run_id });
  const contract = 'order:quantity-unit';
  const leaseUntil = new Date(Date.now() + 300_000).toISOString();
  const { problem: { id: problemId } } = await reader('createProblem', {
    title: 'Display', description: 'Cart quantity', command: command('task'),
  });
  await reader('claimProblem', { problemId, command: command('claim') });
  const { intent } = await reader('declareWorkIntent', {
    problemId, readScopes: ['cart/render.ts'], contractRefs: [contract], leaseUntil, command: command('intent'),
  });
  const original = { problemId, status: 'in-progress', output: { unit: 'items', format: 'integer' } };
  await reader('updateProblem', { ...original, command: command('draft') });
  const change = { kind: 'contract', severity: 'blocking', scopes: ['warehouse/volume.ts'], contractRefs: [contract],
    summary: 'Amounts are now measured in litres.', openingQuestion: 'Which display rule needs a new precision?',
    command: command('change') };
  // Both plugin monitors were offline when the author reported the change.
  const published = await writer('recordWorkChange', change);
  const [{ impactId, openingMessageId }] = published.contacts;
  expect(published.contacts[0]).toMatchObject({
    targetProblemId: problemId, targetAgentId: recipient,
    matchingReasons: [{ kind: 'contractRef', target: contract, source: contract }],
  });
  expect((await writer('recordWorkChange', change)).coordination.replayed).toBe(true);
  const monitor = watch('claude');
  await wait('consumer wakeup', () => received().length === 1);
  expect(received()).toEqual([{ impactId }]);
  const { impacts: [impact] } = await reader('listImpacts', { impactId });
  const { events: [row] } = await reader('readWorkspaceEvents', { changeId: impact.changeId });
  expect(row.data.change).toEqual(published.change);
  const thread = async () => (await reader('readChannel', { problemId, impactId })).messages;
  expect(await thread()).toMatchObject([{ id: openingMessageId, content: change.openingQuestion }]);
  await reader('acknowledgeImpact', { impactId, disposition: 'accepted', command: command('ack') });
  await stop(monitor);
  const restartContext = start('claude');
  expect(restartContext).toContain('1 handoff');
  const question = { problemId, impactId, content: 'The cart formats only integers. How many decimal digits?',
    requestReply: true, replyTo: openingMessageId, command: command('question') };
  const { message: { id: responseId } } = await reader('postMessage', question);
  expect((await reader('postMessage', question)).coordination.replayed).toBe(true);

  watch('codex');
  watch('codex');
  await wait('author wakeup', () => queued().length >= 1);
  expect(queued()).toEqual([['queue', '--thread', sessions.codex, '--message', JSON.stringify({ impactId, messageId: responseId })]]);
  const response = await writer('readChannel', { problemId, impactId, messageId: responseId });
  expect(response.messages).toMatchObject([{ content: question.content, agentId: recipient }]);
  const answer = { problemId, impactId, content: 'Two fractional digits.', replyTo: responseId, command: command('answer') };
  const { message } = await writer('postMessage', answer);
  watch('claude');
  await wait('answer after reconnect', () => received().length >= 2);
  expect(received()).toEqual([{ impactId }, { impactId, messageId: message.id }]);
  const output = { unit: 'litres', format: 'two fractional digits', sourceImpactId: impactId };
  await reader('updateProblem', { problemId, status: 'resolved', intentGeneration: intent.generation,
    output, resolution: 'Updated cart quantity units and display.', command: command('done') });
  const saved = await writer('listProblems', { problemId });
  expect(saved.problems[0].output).toEqual(output);
  expect((await writer('listImpacts', { needsAttention: true })).count).toBe(0);
  expect((await reader('listImpacts', { needsAttention: true })).count).toBe(0);
  expect(await thread()).toHaveLength(3);
  expect(queued()).toHaveLength(1);
  expect(read('SELECT * FROM sessions ORDER BY host')).toEqual(rows);
  const oracle = await writer('readWorkspaceEvents', {});
  expect(oracle.events.filter((e: any) => e.type === 'impact_acknowledged')).toHaveLength(1);
  expect(oracle.events.filter((e: any) => e.type === 'message_posted')).toHaveLength(3);
  const snapshot = await (await fetch(origin + '/hub/workspaces/' + workspaceId + '/snapshot')).json();
  expect(snapshot.channels.find((channel: any) => channel.problemId === problemId).messages).toEqual(await thread());
  expect(snapshot.problems.find((task: any) => task.id === problemId).output).toEqual(output);
  const evidence = process.env.CELLD_IT_EVIDENCE_DIR!;
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, 'handoff-watch.json'), JSON.stringify({
    workspaceId, producer, recipient, problemId, impactId, observedMonitor: received(), capturedQueue: queued(),
    thread: await thread(), saved: saved.problems[0], journal: oracle.events.map((e: any) => [e.sequence, e.type]),
  }, null, 2));
});
