#!/usr/bin/env node
// A trusted relay for an explicitly selected local celld workspace. Every
// operation goes through the public Hub route. The caller cannot supply a URL,
// actor, workspace, message body or evidence of an impact through the CLI.
import { pathToFileURL } from "node:url";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";
import { canonical, check } from "./primitives.mjs";

const unpack = (value) => (typeof value === "string" ? JSON.parse(value) : value);
export async function deliverQueue(local, connect = connectHub) {
  const queue = await local("outbox");
  const { workspaceId, agentId, teamRunId } = queue;
  const { hub } = connect(queue.url);
  const request = async (op, params) => unpack(await hub(op, { workspaceId, agentId, ...params }));
  const stored = [];
  const reported = [];
  const failed = [];
  for (const change of queue.reports) {
    try {
      const result = await request("recordWorkChange", {
        kind: "contract",
        summary: change.delta,
        contractRefs: [change.family],
        severity: "advisory",
        command: { id: "source-" + change.changeId, teamRunId },
      });
      check(result.change.agentId === agentId && result.change.contractRefs.includes(change.family));
      const key = result.change.changeId;
      await local("confirmReport", { changeId: change.changeId, externalChange: key }, "store-" + change.changeId);
      reported.push({ changeId: change.changeId, externalChange: key, impacts: result.impactIds });
    } catch {
      failed.push({ id: change.changeId, stage: "report" });
    }
  }
  for (const row of queue.messages) {
    try {
      const problemId = row.channel;
      const current = (await request("listProblems", {})).problems.find((problem) => problem.id === problemId);
      check(current?.assignedTo === row.owner && current.status === "in-progress", "FENCED");
      const body = {
        schema: "uc.contact/1",
        exchange: row.exchange,
        request: row.message,
        origin: row.author ?? "workspace",
        recipient: row.recipient,
        change: row.changeId,
        assignment: row.generation,
        replyTo: row.replyTo,
        question: !!row.question,
        text: row.text,
      };
      const content = canonical(body);
      const command = { id: "contact-" + row.message, teamRunId };
      const id = "msg:" + command.id;
      const readback = async () => {
        const channel = await request("readChannel", { problemId });
        check(!channel.total || channel.messages.length === channel.total, "INCOMPLETE");
        const match = channel.messages.find((message) => message.id === id);
        if (!match) return false;
        check(match.agentId === agentId && match.content === content, "FENCED");
        return true;
      };
      // Every retry reads before attempting the same idempotent command.
      if (!(await readback())) {
        await request("postMessage", { problemId, content, command });
        check(await readback(), "INCOMPLETE");
      }
      await local("confirmPost", { message: row.message, hubMessage: id }, "post-" + row.message);
      stored.push(id);
    } catch {
      failed.push({ id: row.message, stage: "channel" });
    }
  }
  return { reported, stored, failed };
}

export async function readImpact(hub, scope, impactId) {
  const impacts = unpack(await hub("listImpacts", { ...scope, targetAgentId: scope.agentId }));
  const impact = impacts.impacts.find(
    (item) => item.impactId === impactId && item.targetAgentId === scope.agentId,
  );
  check(impact, "UNAVAILABLE");
  let after = 0;
  for (let page = 0; page < 100; page++) {
    const journal = unpack(await hub("readWorkspaceEvents", { ...scope, after, limit: 100 }));
    if (!journal.events.length) break;
    for (const entry of journal.events) {
      check(entry.sequence === after + 1, "INCOMPLETE");
      after = entry.sequence;
      if (entry.type === "work_change_recorded" && entry.data.change.changeId === impact.changeId) {
        return { impact, change: entry.data.change };
      }
    }
  }
  throw new Error("INCOMPLETE");
}

// Resolve only an existing, previously read-back change and current assignment.
// The local review and Hub impact acknowledgment remain distinct operations.
export async function receiveImpact(local, impactId, connect = connectHub) {
  const target = await local("outbox");
  const { hub } = connect(target.url);
  const scope = { workspaceId: target.workspaceId, agentId: target.agentId };
  const { impact, change } = await readImpact(hub, scope, impactId);
  check(change.changeId.startsWith("chg:source-"), "UNAVAILABLE");
  const changeId = change.changeId.slice("chg:source-".length);
  const { exchanges } = await local("inbox");
  const matches = exchanges.filter(
    (row) =>
      row.changeId === changeId &&
      row.channel === impact.targetProblemId &&
      row.owner === scope.agentId &&
      row.producer === change.agentId &&
      change.contractRefs.includes(row.family),
  );
  check(matches.length === 1, "UNAVAILABLE");
  const row = matches[0];
  const current = unpack(await hub("listProblems", scope)).problems.find((problem) => problem.id === row.channel);
  check(current?.assignedTo === scope.agentId && current.status === "in-progress", "FENCED");
  return local(
    "attachImpact",
    {
      work: row.work,
      generation: row.generation,
      changeId,
      externalChange: change.changeId,
      impact: impactId,
      matches: canonical({
        generation: impact.targetIntentGeneration,
        reasons: impact.matchingReasons,
        severity: impact.severity,
      }),
    },
    "attach-" + row.exchange,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const binding = process.argv[2];
  const local = (op, p, key) => call(binding, op, p, key);
  const result = process.argv[3] ? await receiveImpact(local, process.argv[3]) : await deliverQueue(local);
  console.log(JSON.stringify(result));
  if (result.failed?.length) process.exitCode = 1;
}
