#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, link, unlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connectHub, readJournal } from "./rfc0002/hub.mjs";

const { values: opt, positionals: [action] } = parseArgs({ allowPositionals: true, options: {
  dir: { type: "string" }, url: { type: "string" }, workspace: { type: "string" }, agent: { type: "string" },
  thread: { type: "string" }, "app-server": { type: "string" },
} });
const identifier = "payments/identifier", response = "payments/invalid-identifier-response";
const schema = "Identifier schema", adapter = "API adapter", integration = "Identifier integration check";
const required = (...keys) => {
  for (const key of keys) if (!opt[key]?.trim()) throw new Error(`Missing --${key}`);
};
const directory = resolve(opt.dir || ".");
const file = name => join(directory, name);
const read = async name => JSON.parse(await readFile(file(name), "utf8"));
async function publish(name, data) {
  // Show the monitor only complete bindings and refuse to replace another run.
  const temp = file("." + randomUUID());
  await writeFile(temp, typeof data === "string" ? data : JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    await link(temp, file(name));
  } catch (error) {
    if (error.code !== "EEXIST" || (await readFile(temp, "utf8")) !== (await readFile(file(name), "utf8"))) throw error;
  } finally { await unlink(temp); }
}

const standing = `Use the native Hub tools. Register once, retain your durable agentId, and pass it and workspaceId on all later reads and writes. Use one operation per call and a stable command.id per logical mutation. On an impact, call listImpacts with your own agentId and targetAgentId, select the supplied ID, and read its committed change by changeId through readWorkspaceEvents. Post the implication in the target problem's channel and acknowledge the impact with disposition "accepted". Finish the targeted problem with updateProblem using status "resolved", a resolution explaining the revision, intentGeneration from its current intent, and output containing the revised design and actual sourceImpactId. Read the problem back with listProblems and verify the resolved status and saved output. Record a separate work change for a material change to a contract you own.`;
const intent = (label, reads, writes) =>
  `Claim "${label}" and declare an intent with readScopes ${JSON.stringify(reads)}, writeScopes ${JSON.stringify(writes)}, and contractRefs ${JSON.stringify([...reads, ...writes].map(s => "contract:" + s))}.`;

function claimed(problems, title) {
  const matches = problems.filter(p => p.title === title && p.assignedTo);
  if (matches.length !== 1) throw new Error(`Expected one claimed "${title}"`);
  return matches[0];
}
function checkIntent(rows, problem, runId, reads, writes) {
  const latest = rows.filter(row => row.type === "work_intent_declared" &&
    row.data.intent.problemId === problem.id && row.data.intent.agentId === problem.assignedTo).at(-1)?.data.intent;
  const same = (actual, expected) => Array.isArray(actual) &&
    JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());
  if (!latest || latest.teamRunId !== runId || (action !== "readback" && Date.parse(latest.leaseUntil) <= Date.now()) ||
      !same(latest.readScopes, reads) || !same(latest.writeScopes, writes) ||
      !same(latest.contractRefs, [...reads, ...writes].map(scope => "contract:" + scope))) {
    throw new Error(`The active dependency for "${problem.title}" differs from the setup brief`);
  }
}

async function prepare() {
  required("url", "dir");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let run;
  try { run = await read("run.json"); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const setup = fileURLToPath(new URL("./release-setup", import.meta.url));
    const preflight = JSON.parse(execFileSync(setup, [opt.url], { encoding: "utf8" }));
    run = { runId: randomUUID(), url: opt.url, lease: new Date(Date.now() + 86_400_000).toISOString(), preflight };
    await publish("run.json", run);
  }
  if (run.url !== opt.url) throw new Error("This run directory belongs to a different Hub");
  const { runId, lease } = run;
  await publish("mcp.json", { mcpServers: { agentcad: { type: "http", url: opt.url } } });
  await publish("codex-setup.md", `${standing}

As schema owner, create a new private celld workspace named ${runId}. Verify coordination.backend is celld and mainSessionId is celld:<workspaceId> from the returned result. Use command.teamRunId "${runId}" and leaseUntil "${lease}". Create two separate problems. ${intent(schema, [], [identifier])} ${intent(integration, [response], [])}

Save the initial schema with paymentMethodIdType set to integer and the integration check's current malformed-identifier expectation as in-progress problem outputs. Store the JSON Schema type in paymentMethodIdType and any separately specified format in paymentMethodIdFormat. Use expectedHttpStatus and expectedErrorCode for the integration check. Honor the data types in the contract when revising the check. Keep the integration intent active until its own impact arrives. Report the workspaceId and your agentId. Finish this setup turn and wait for the visitor.\n`);
  console.log(file("codex-setup.md"));
}

async function bind() {
  required("dir");
  const run = await read("run.json");
  const codex = action === "bind-codex" ? null : await read("codex.json");
  if (!codex) required("workspace", "agent", "thread", "app-server");
  const scope = codex ? { workspaceId: codex.workspaceId, agentId: codex.agentId } :
    { workspaceId: opt.workspace, agentId: opt.agent };
  const { hub } = connectHub(run.url);
  const problems = (await hub("listProblems", scope)).problems;
  const rows = await readJournal(hub, scope);
  const producer = claimed(problems, schema), check = claimed(problems, integration);
  if (producer.assignedTo !== scope.agentId || check.assignedTo !== scope.agentId) throw new Error("Codex must own the two named problems");
  checkIntent(rows, producer, run.runId, [], [identifier]);
  checkIntent(rows, check, run.runId, [response], []);
  if (action === "bind-codex") {
    if (producer.output?.paymentMethodIdType !== "integer" || check.output?.expectedHttpStatus == null ||
        check.output?.expectedErrorCode == null) throw new Error("Publish both starting designs before binding");
    await publish("codex.json", { ...scope, url: run.url, appServer: opt["app-server"], threadId: opt.thread,
      schemaProblemId: producer.id, integrationProblemId: check.id });
    await publish("claude-setup.md", `${standing}

As API owner, register a distinct agent and join workspace ${scope.workspaceId}. Use command.teamRunId "${run.runId}" and leaseUntil "${run.lease}". Create a problem. ${intent(adapter, [identifier], [response])}

Save the initial adapter design with paymentMethodIdType set to integer. Store the JSON Schema type in paymentMethodIdType and any separately specified format in paymentMethodIdFormat. Your adapter also owns the malformed-identifier response. When the design changes, decide its actual HTTP status and error code, store those as httpStatus and errorCode in the resolved design, and commit the material response change under its own scoped contract. Report your problem and agent IDs, finish your setup turn and wait for impacts.\n`);
    console.log(file("claude-setup.md"));
    return;
  }
  const consumer = claimed(problems, adapter);
  if (consumer.assignedTo === scope.agentId) throw new Error("Claude needs a distinct durable actor");
  checkIntent(rows, consumer, run.runId, [identifier], [response]);
  if (action === "bind-claude") {
    if (consumer.output?.paymentMethodIdType !== "integer") throw new Error("Publish the initial consumer design before binding");
    await publish("claude.json", { url: run.url, workspaceId: scope.workspaceId, agentId: consumer.assignedTo, problemId: consumer.id });
    console.log(file("claude.json"));
    return;
  }
  const impacts = (await hub("listImpacts", scope)).impacts;
  const results = [];
  for (const [sender, target, contract] of [[producer, consumer, identifier], [consumer, check, response]]) {
    const impact = impacts.find(i => i.impactId === target.output?.sourceImpactId);
    const change = rows.find(row => row.type === "work_change_recorded" && row.data.change.changeId === impact?.changeId);
    const detected = rows.find(row => row.type === "impact_detected" && row.data.impact.impactId === impact?.impactId);
    const acknowledgement = rows.find(row => row.type === "impact_acknowledged" && row.data.impactId === impact?.impactId);
    const resolution = rows.find(row => row.type === "problem_status_changed" && row.data.problemId === target.id &&
      row.data.status === "resolved" && row.data.output?.sourceImpactId === impact?.impactId);
    const channel = (await hub("readChannel", { ...scope, problemId: target.id })).messages;
    const post = rows.find(row => row.type === "message_posted" && row.data.problemId === target.id &&
      row.actor.agentId === target.assignedTo && row.sequence > detected?.sequence &&
      row.sequence < acknowledgement?.sequence && channel.some(m => m.id === row.data.message.id && m.content === row.data.message.content));
    if (!change || !detected || !post || !acknowledgement || !resolution || target.status !== "resolved" ||
        impact.targetAgentId !== target.assignedTo || impact.targetProblemId !== target.id ||
        change.actor.agentId !== sender.assignedTo || !change.data.change.contractRefs.includes("contract:" + contract) ||
        impact.disposition !== "accepted" || acknowledgement.sequence >= resolution.sequence) {
      throw new Error(`Incomplete durable handoff to "${target.title}"`);
    }
    if (results.length && change.sequence <= results[0].detectedSequence) throw new Error("Reverse change preceded the first impact");
    results.push({ changeId: impact.changeId, changeSummary: change.data.change.summary, detectedSequence: detected.sequence, eventId: detected.eventId, impactId: impact.impactId,
      problemId: target.id, explanation: post.data.message.content, output: target.output });
  }
  if (consumer.output.paymentMethodIdType !== "string" || !Number.isInteger(consumer.output.httpStatus) ||
      typeof consumer.output.errorCode !== "string" || !consumer.output.errorCode.trim() ||
      check.output.expectedHttpStatus !== consumer.output.httpStatus || check.output.expectedErrorCode !== consumer.output.errorCode ||
      !results[1].changeSummary.includes(String(consumer.output.httpStatus)) || !results[1].changeSummary.includes(consumer.output.errorCode)) {
    throw new Error("Codex's integration check differs from Claude's published API response");
  }
  await publish("hub-readbacks.json", results);
  console.log(file("hub-readbacks.json"));
}

try {
  if (action === "prepare") await prepare();
  else if (["bind-codex", "bind-claude", "readback"].includes(action)) await bind();
  else throw new Error("Use prepare, bind-codex, bind-claude, or readback.");
} catch (error) { console.error(error.message); process.exitCode = 1; }
