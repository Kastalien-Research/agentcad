// Runs in a fresh host directory with only a fixed comparison program and data.
// Each command appends its own launch record outside both destinations.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual as equal } from "node:util";
import { digest } from "./files.mjs";

const here = process.cwd();
const ledger = join(here, "commands.jsonl");
const lines = file => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
const append = (file, row) => appendFileSync(file, JSON.stringify(row) + "\n");
const compare = `
  const { appendFileSync } = require("node:fs");
  const [ledger, agent, input] = process.argv.slice(1);
  const check = JSON.parse(input);
  const payload = "check " + check.id + "\\nactual " + check.actual + "\\nexpected " + check.expected + "\\n";
  const exit = Number(check.actual !== check.expected);
  appendFileSync(ledger, JSON.stringify({ agent, call: check.id, pid: process.pid,
    owner: process.ppid, payload, exit }) + "\\n");
  process.stdout.write(payload);
  process.exitCode = exit;
`;
const command = (agent, check) => [process.execPath, "-e", compare, ledger, agent, JSON.stringify(check)];
const script = process.argv[1];

async function archive({ workers, policy }, producing) {
  const { grant, initialize, loadProfile, transact, uid } = await import("../../src/memory/core.ts");
  const { Broker, wire } = await import("../../src/memory/service.ts");
  const { witness } = await import("../../src/memory/launcher.ts");
  const { Vault } = await import("../../src/memory/vault.ts");
  const tree = join(here, "tree");
  const produce = input => execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, "worker"],
    { input: JSON.stringify(input), timeout: 20000, stdio: ["pipe", "ignore", "pipe"] });
  if (producing) {
    const [worker, ...children] = workers;
    const { agent, credential, checks } = worker;
    const profile = loadProfile(credential);
    append("workers", { agent, pid: process.pid, parentPid: process.ppid });
    for (const check of checks) {
      const receipt = witness(profile, tree, { action: check.id, call: check.id, turn: "run",
        approveStdout: policy[worker.parent ? "children" : "parents"] === "full", targets: [], grounding: { status: "none" } },
      command(agent, check));
      append("receipts", { agent, call: check.id, exit: receipt.exitCode, publication: receipt.publication });
    }
    for (const child of children) produce({ workers: [child], policy });
    return;
  }
  mkdirSync(tree);
  const { dir } = initialize(join(here, "memory"), tree);
  const defaults = { epoch: "run", host: "executor", destination: "service", session: uid(), expires: Date.now() + 60000 };
  const classes = ["proposal", "dispatch", "test_result"];
  const streams = new Map();
  const bound = workers.map(worker => {
    const shared = policy[worker.parent ? "children" : "parents"] !== "private";
    const { file } = grant(dir, tree, { ...defaults, actor: worker.agent, child: worker.parent ? worker.agent : undefined,
      classes, shared: shared ? classes : [], permissions: ["capture", "standing", "body"] });
    const binding = transact(loadProfile(file), tree, s => {
      const { actor, stream } = new Vault(s, "project");
      return { actor, stream };
    });
    streams.set(binding.stream, { ...binding, worker });
    return { ...worker, credential: file };
  });
  produce({ workers: bound, policy });
  const exitedAt = Date.now();
  const launches = lines(ledger), processes = lines("workers"), receipts = lines("receipts");
  if (processes.length !== workers.length || receipts.length !== launches.length ||
      processes.some((p, i) => p.agent !== workers[i].agent || p.parentPid !== (i ? processes[0].pid : process.pid)) ||
      launches.some((l, i) => l.owner !== processes.find(p => p.agent === l.agent)?.pid ||
        l.call !== receipts[i].call || l.agent !== receipts[i].agent || l.exit !== receipts[i].exit)) {
    throw new Error("Incomplete process ledger.");
  }
  const reader = grant(dir, tree, { ...defaults, actor: uid(), session: uid(), permissions: ["read", "team"] });
  const broker = new Broker(loadProfile(reader.file), tree);
  const read = (op, params) => broker.call({ schema: wire, requestId: uid(), op, params, audience: "project" }, true).items;
  const sessions = read("sessions", { limit: 50 });
  // Preserve the destination's order inside each worker, independent of
  // session listing order. Verify both session and actor, including siblings.
  const actual = [], recovered = [];
  for (const session of sessions) {
    const binding = streams.get(session.session_ref);
    const agent = binding && binding.actor === session.actor_ref && !!binding.worker.parent === session.child
      ? binding.worker.agent : null;
    const events = read("turns", { session: session.session_ref, limit: 50 });
    for (const event of events.filter(e => e.kind === "test_result")) {
      const body = event.text === undefined ? null : read("read", { ref: event.ref, encoding: "text" })[0];
      const call = event.call_ref;
      const dispatch = events.find(d => d.kind === "dispatch" && d.call_ref === call && d.ordinal < event.ordinal &&
        body?.links.some(link => link.relation === "observed_from" && d.ref === link.target));
      const automatic = !!dispatch && receipts.some(r => r.agent === agent && r.call === call && r.publication === event.ref);
      recovered.push({ agent, call, event: event.ref, ordinal: event.ordinal, session: session.session_ref,
        dispatch: dispatch?.ref, digest: body?.digest });
      actual.push({ agent, call, result: event.result, payload: body?.body ?? null, automatic });
    }
  }
  const order = workers.map(w => w.agent);
  actual.sort((a, b) => order.indexOf(a.agent) - order.indexOf(b.agent));
  return { actual, wire: { workers: processes, launches, receipts, sessions, recovered, exitedAt, readAt: Date.now() } };
}

// A separate trace producer stops at each call until the host acknowledges
// its read. Deferred batches are published only once the last stop is released.
async function traceProducer({ workers, policy }) {
  const receiver = policy.visibility === "after-exit" ? "private" : "receiver";
  const resumes = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const pending = [];
  append(receiver, { run: digest(workers) });
  for (const { agent, checks } of workers) for (const check of checks) {
    const [program, ...args] = command(agent, check);
    let payload, result;
    try {
      payload = execFileSync(program, args, { encoding: "utf8", timeout: 3000 });
      result = "success";
    } catch (error) {
      if (error.status !== 1 || error.signal) throw error;
      result = "failure";
      payload = error.stdout;
    }
    const event = { agent, call: check.id, result, payload: policy.detail === "full" ? payload : null };
    if (policy.flush === "call") append(receiver, event);
    else pending.push(event);
    console.log(JSON.stringify({ call: check.id, at: Date.now() }));
    if ((await resumes.next()).value !== check.id) throw new Error("Trace interrupted.");
    append("resumed", { call: check.id, resumedAt: Date.now() });
  }
  for (const row of pending) append(receiver, row);
  if (receiver === "private") renameSync(receiver, "receiver");
  process.stdin.destroy();
}

async function trace(input) {
  const child = spawn(process.execPath, [script, "trace", JSON.stringify(input)],
    { stdio: ["pipe", "pipe", "inherit"], timeout: 20000 });
  const done = once(child, "close");
  const pauses = [];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const { call, at } = JSON.parse(line);
      let visible = null;
      try { visible = lines("receiver"); } catch (error) { if (error.code !== "ENOENT") throw error; }
      pauses.push({ call, at, visible, readAt: Date.now() });
      child.stdin.write(call + "\n");
    }
    if ((await done)[0] !== 0) throw new Error("Trace failed.");
  } finally { child.stdin.end(); }
  const launches = lines(ledger), resumed = lines("resumed");
  if (pauses.length !== launches.length || pauses.some((p, i) =>
    p.call !== launches[i].call || launches[i].owner !== child.pid || p.call !== resumed[i]?.call ||
    p.readAt < p.at || p.readAt > resumed[i].resumedAt)) throw new Error("Missing pause.");
  for (const [i, pause] of pauses.entries()) pause.resumedAt = resumed[i].resumedAt;
  const final = lines("receiver");
  const gap = pauses.find((p, i) => !equal(p.visible, final.slice(0, i + 2)));
  const actual = pauses.some(p => !p.visible) ? null : (gap ?? pauses.at(-1)).visible;
  return { actual, wire: { launches, pauses, final } };
}

if (process.argv[2] === "trace") await traceProducer(JSON.parse(process.argv[3]));
else {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const result = input.policy.protocol === "uc.archive/1"
    ? await archive(input, process.argv[2] === "worker") : await trace(input);
  if (result) console.log(JSON.stringify(result));
}
