/**
 * One-shot host bridge. Call on a wake, reconnect or an explicit sync.
 * Hub operations go through its public membership-checked route. No calls to
 * acknowledgeImpact, no imported channel bodies and no implicit redeclaration.
 */
import { pathToFileURL } from "node:url";
import { connectHub } from "./hub.mjs";
import { connect } from "./memory-client.mjs";
import { projectLocation } from "./project.mjs";

const demand = value => { if (!value) throw new Error("INCOMPLETE"); };

async function assigned(hub, job) {
  if (!job.expected) return;
  const { workspaceId, agentId, problemId } = job.args;
  const list = await hub("listProblems", { workspaceId, agentId });
  const task = list.problems.find(p => p.id === problemId);
  demand(task && task.assignedTo === job.expected && task.status === "in-progress");
}

async function stored(hub, args) {
  const { workspaceId, problemId, agentId } = args;
  const result = await hub("readChannel", { workspaceId, problemId, agentId });
  demand(result.problemId === problemId && result.count === result.total);
  const message = result.messages.find(m => m.id === "msg:" + args.command.id);
  if (message) demand(message.agentId === agentId && message.content === args.content);
  return message?.id;
}

export async function drain(call, hub) {
  let count = 0;
  for (const job of (await call("bridgeQueue")).items) {
    const { operation, args, id } = job;
    const { workspaceId, agentId } = args;
    await assigned(hub, job);
    let remote, impacts;
    switch (operation) {
      case "postMessage": {
        remote = await stored(hub, args);
        if (!remote) {
          const response = await hub(operation, args);
          demand(response.message?.id === "msg:" + id);
          remote = await stored(hub, args);
        }
        break;
      }
      case "recordWorkChange": {
        const response = await hub(operation, args);
        demand(response.change?.changeId === "chg:" + id && response.change.agentId === agentId);
        remote = response.change.changeId;
        const observed = await hub("listImpacts", { workspaceId, agentId });
        const page = await hub("readWorkspaceEvents", {
          workspaceId, agentId, after: response.coordination.firstEventSequence - 1, limit: 1,
        });
        const event = page.events[0];
        demand(event?.type === "work_change_recorded" && event.data.change.changeId === remote &&
          event.data.change.agentId === agentId);
        impacts = observed.impacts.filter(i => i.changeId === remote).map(i => ({
          impactId: i.impactId, changeId: i.changeId, targetAgentId: i.targetAgentId,
          targetProblemId: i.targetProblemId, targetIntentGeneration: i.targetIntentGeneration,
        }));
        demand(impacts.length === response.impactCount && impacts.every(i => response.impactIds.includes(i.impactId)));
        break;
      }
      case "declareWorkIntent": {
        const response = await hub(operation, args);
        const intent = response.intent;
        demand(intent?.agentId === agentId && intent.problemId === args.problemId &&
               args.contractRefs.every(r => intent.contractRefs.includes(r)));
        remote = intent.intentId;
        break;
      }
      default:
        throw new Error("UNSUPPORTED");
    }
    demand(remote);
    await call("bridgeReceipt", { id, remote, impacts }, { requestId: "receipt-" + id });
    count++;
  }
  return { stored: count };
}

export async function importJournal(call, hub) {
  const { after, fence, workspace, agentId, sourceEpoch } = await call("openImporter");
  const page = await hub("readWorkspaceEvents", { agentId, workspaceId: workspace, after, limit: 25 });
  demand(page.count === page.events.length && page.coordination?.backend === "celld");
  const events = page.events.map(({ schemaVersion, sequence, eventId, type, workspaceId }) => {
    demand(schemaVersion === "hub-event-v1" && workspaceId === workspace);
    return { sequence, eventId, type };
  });
  return call("importPage", { after, fence, sourceEpoch, events });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const url = new URL(process.argv[3]);
  demand(["drain", "journal"].includes(mode) && url.hostname === "127.0.0.1" && url.protocol === "http:"
         && url.pathname === "/mcp/modern" && !url.username && !url.password && !url.search && !url.hash);
  const call = connect(process.env.UNICOMPLEX_BRIDGE_PROFILE, projectLocation(process.cwd()).worktree);
  const { hub } = connectHub(url.href);
  console.log(JSON.stringify(await (mode === "drain" ? drain : importJournal)(call, hub)));
}
