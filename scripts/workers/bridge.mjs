// Host only. The pipe ends at this allowlist. Workers cannot execute Code
// Mode, register, impersonate another actor, change an intent or launch jobs.
import { createHash } from "node:crypto";
import { z } from "zod";
import { openWiki } from "../../plugins/unicomplex-impact/wiki.mjs";
import { channelNotices, offer } from "../../plugins/unicomplex-impact/notices.mjs";
import { hookInput, inScope, workerTools } from "./protocol.mjs";
import { readTree } from "../acceptance/files.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
const scope = w => ({ workspaceId: w.workspaceId, agentId: w.agentId });

export function mutate(hub, w, method, fields, key = digest(fields)) {
  return hub(method, { ...fields, ...scope(w), command: {
    teamRunId: w.teamRunId, id: "sv-" + w.id + "-" + method + "-" + key,
  } });
}

export async function bind(hub, w, save) {
  if (!w.agentId) {
    const result = await hub("register", { name: "SandVault " + w.client + " " + w.id.slice(0, 8), clientInfo: w.client });
    if (!result.agentId) throw new Error("Could not register the worker.");
    w.agentId = result.agentId;
    save();
  }
  if (!w.generation) {
    await mutate(hub, w, "joinWorkspace", {});
    if (!w.problemId) {
      const { problem } = await mutate(hub, w, "createProblem", { title: w.title, description: w.task });
      w.problemId = problem.id;
      save();
    }
    await mutate(hub, w, "claimProblem", { problemId: w.problemId, branchId: w.branch });
  }
  if (!w.generation || Date.parse(w.leaseUntil) < Date.now() + 3600_000) {
    w.nextLease ??= new Date(Date.now() + 24 * 3600_000).toISOString();
    save();
    const { problemId, readScopes, writeScopes, contractRefs } = w;
    const { intent, coordination } = await mutate(hub, w, "declareWorkIntent", {
      problemId, branchId: w.branch, readScopes, writeScopes, contractRefs, leaseUntil: w.nextLease,
    });
    if (intent.agentId !== w.agentId || intent.problemId !== w.problemId || !intent.generation) {
      throw new Error("Worker intent did not match the assignment.");
    }
    w.generation = intent.generation;
    w.fromSequence ??= coordination?.lastEventSequence ?? 0;
    w.leaseUntil = intent.leaseUntil;
    delete w.nextLease;
    save();
  }
}

// Some Hubs also track directed questions independently of acknowledgment.
// Use only questions addressed to this identity in its own assigned task.
const questions = (w, impact) => (impact.openQuestions ?? [])
  .filter(q => q.recipientAgentId === w.agentId).map(q => q.messageId);

export const notices = (w, inbox) => inbox.flatMap(i => [i.impactId, ...questions(w, i)]);

export async function workerInbox(hub, w) {
  const result = await hub("listImpacts", { ...scope(w), targetAgentId: w.agentId, needsAttention: true,
    problemId: w.problemId, channelNotices: "hook" });
  const impacts = result.impacts.filter(i => i.targetAgentId === w.agentId && i.targetProblemId === w.problemId &&
    (i.status === "pending" || questions(w, i).length));
  return { impacts, messages: channelNotices(result).filter(m => m.problemId === w.problemId) };
}

export async function pending(hub, w) {
  return (await workerInbox(hub, w)).impacts;
}

async function origin(hub, w, changeId) {
  let after = w.fromSequence ?? 0;
  for (;;) {
    const { events } = await hub("readWorkspaceEvents", { ...scope(w), after, limit: 100 });
    const found = events.find(e => e.type === "work_change_recorded" && e.data.change.changeId === changeId);
    if (found) return found.data.change;
    const last = events.at(-1)?.sequence;
    if (!last || last <= after) throw new Error("Could not verify the originating change.");
    after = last;
  }
}

export function wikiFor(w) {
  const wiki = openWiki(w.cwd);
  if (w.wiki && !wiki) throw new Error("The enrolled Decision Wiki is missing. Restore it before editing.");
  if (wiki) w.wiki = true;
  return wiki;
}

function decisionHook(w, input) {
  const { session_id, event, paths = [], ...args } = hookInput.parse(input);
  if (w.session && session_id !== w.session) throw new Error("Unexpected native worker session.");
  if (w.client === "claude" ? args.turn_id || event === "pre-model-request" : event === "post-tool-batch") {
    throw new Error("Wrong client delivery boundary.");
  }
  const wiki = wikiFor(w);
  if (event === "pre-tool-use") {
    if (!paths.length) return;
    if (!paths.every(p => inScope(p, w.writeScopes))) throw new Error("This edit is outside the assigned write scopes.");
    // Only canonical, guest-resolved paths cross the boundary. No command,
    // guest cwd or patch body is ever interpreted against the host filesystem.
    args.tool_name = "apply_patch";
    args.tool_input = { command: paths.map(p => "*** Update File: " + p).join("\n") };
  }
  const result = wiki?.hook(event, { ...args, session_id: "sv-" + w.id + "-" + session_id, cwd: w.cwd });
  if (event === "session-start" && result) {
    result.hookSpecificOutput.additionalContext += "\nWorker access is read-only for decisions. Request authorized decisions from the supervisor.";
  }
  if (event === "stop" && result?.decision === "block") {
    w.decisionRequest = result.reason;
    result.reason = "Report this decision request to the supervisor.\n" + result.reason;
  }
  return result;
}

export function createBridge(hub, w, save) {
  const read = new Map();
  const opened = new Map();
  const channel = async (selector = {}) => (await hub("readChannel", {
    ...scope(w), problemId: w.problemId, limit: 30, ...selector,
  })).messages;
  return async (name, input) => {
    if (Date.parse(w.leaseUntil) <= Date.now()) throw new Error("Worker lease expired.");
    if (name === "hook") {
      if (!w.started && input.event !== "session-start") throw new Error("Worker startup hook has not completed.");
      const event = hookInput.parse(input).event;
      w.hookTrace ??= {};
      w.hookTrace[event] = (w.hookTrace[event] ?? 0) + 1;
      if (event === "pre-tool-use" || event === "stop") {
        const inbox = await workerInbox(hub, w);
        const blocks = inbox.impacts.filter(i => i.severity === "blocking" && !(event === "stop" && i.respondedAt));
        let notice;
        try { notice = await offer(hub, scope(w), w.teamRunId, inbox, true); }
        catch (error) { if (!blocks.length && event !== "stop") throw error; }
        if (blocks.length || notice) {
          w.pending = blocks.map(i => i.impactId);
          save();
          const reason = [blocks.length ? "Blocking impact. Use read_impact, reply and acknowledge before continuing. " +
            w.pending.join(" ") : "", notice].filter(Boolean).join("\n");
          return event === "stop" ? { decision: "block", reason } : { hookSpecificOutput: {
            hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
        }
      }
      const result = decisionHook(w, input);
      if (input.event === "session-start") {
        w.session = input.session_id;
        w.started = true;
      }
      if (input.event === "pre-tool-use" && input.paths?.length) {
        w.edits ??= [];
        for (const file of input.paths) {
          if (result?.hookSpecificOutput?.permissionDecision !== "deny" && !w.edits.includes(file)) w.edits.push(file);
        }
      }
      save();
      return result;
    }
    if (!Object.hasOwn(workerTools, name)) throw new Error("Unknown worker operation.");
    const args = z.object(workerTools[name][1]).strict().parse(input);
    if (name === "read_message") {
      const message = (await channel({ messageId: args.messageId })).find(m =>
        m.id === args.messageId && m.recipientAgentId === w.agentId && m.agentId !== w.agentId);
      if (!message) throw new Error("No such message for this worker.");
      opened.set(message.id, message.agentId);
      return message;
    }
    if (name === "reply_message") {
      const recipientAgentId = opened.get(args.messageId);
      if (!recipientAgentId) throw new Error("Read the addressed message first.");
      const content = "[" + args.messageId + "] " + args.content;
      const { message } = await mutate(hub, w, "postMessage", { problemId: w.problemId, recipientAgentId, content });
      if (!(await channel({ messageId: message.id })).some(m => m.id === message.id && m.content === content &&
          m.agentId === w.agentId && m.recipientAgentId === recipientAgentId)) throw new Error("Unconfirmed reply.");
      return message;
    }
    if (name === "read_source") {
      if (!inScope(args.file, w.readScopes)) throw new Error("Outside assigned read scopes.");
      return readTree(w.cwd, w.base, args.file)?.slice(0, 60000) ?? null;
    }
    if (name === "read_module") return wikiFor(w)?.read(args.module);
    if (name === "report_change") {
      if (!args.scopes.every(p => inScope(p, w.writeScopes)) || (!args.scopes.length && !w.contractRefs.length)) {
        throw new Error("Report only the assigned changes.");
      }
      return mutate(hub, w, "recordWorkChange", { ...args, contractRefs: w.contractRefs, kind: "implementation" });
    }
    const inbox = await pending(hub, w);
    if (name === "inbox") return inbox;
    const { impactId } = args;
    const impact = inbox.find(i => i.impactId === impactId);
    if (!impact) throw new Error("No such pending impact for this assignment.");
    const open = questions(w, impact);
    if (name === "read_impact") {
      const change = await origin(hub, w, impact.changeId);
      const messages = await channel();
      for (const messageId of open) {
        if (!messages.some(m => m.id === messageId)) {
          const question = (await channel({ messageId })).find(m => m.id === messageId && m.impactId === impactId);
          if (!question) throw new Error("Could not retrieve an open question.");
          messages.push(question);
        }
      }
      read.set(impactId, open);
      return { impact, change, messages };
    }
    if (!read.has(impactId)) throw new Error("Read the impact before responding.");
    const prefix = "[" + impactId + "] ";
    if (name === "reply") {
      const content = prefix + args.content;
      const replyTo = args.replyTo ?? (open.length === 1 ? open[0] : undefined);
      if ((replyTo || open.length) && (!open.includes(replyTo) || !read.get(impactId).includes(replyTo))) {
        throw new Error("Read the current impact and name the open question in replyTo.");
      }
      const addressing = impact.sourceAgentId || replyTo ? { impactId, replyTo } : {};
      const { message } = await mutate(hub, w, "postMessage", { problemId: w.problemId, content, ...addressing });
      if (!(await channel({ messageId: message.id })).some(m => m.id === message.id && m.content === content &&
          m.agentId === w.agentId && (!replyTo || (m.replyTo === replyTo && m.impactId === impactId)))) {
        throw new Error("Worker reply could not be verified.");
      }
      return message;
    }
    if (name === "acknowledge") {
      if (open.length) throw new Error("Answer the open questions before acknowledging this impact.");
      if (!(await channel()).some(m => m.agentId === w.agentId && m.content.startsWith(prefix))) {
        throw new Error("Discuss the impact in its channel first.");
      }
      const result = await mutate(hub, w, "acknowledgeImpact", args);
      const held = (await pending(hub, w)).find(i => i.impactId === impactId);
      if (held && !held.respondedAt) throw new Error("Response could not be verified.");
      if (held) return { ...result, awaitingSenderClearance: true };
      return result;
    }
    throw new Error("Unsupported operation.");
  };
}
