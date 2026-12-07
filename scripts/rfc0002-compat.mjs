#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { connectHub, readJournal } from "./rfc0002/hub.mjs";

const options = Object.fromEntries(["url", "workspace", "reader", "producer", "consumer", "ruling", "out", "packet", "checkout"].map(key => [key, { type: "string" }]));
const { values, positionals: [action] } = parseArgs({ options, allowPositionals: true });
const required = (...keys) => { for (const key of keys) if (!values[key]?.trim()) throw new Error(`Missing --${key}`); };
const json = value => JSON.stringify(value, null, 2) + "\n";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const sample = { paymentMethodId: "018f47a2-7b10-7c91-9adb-2f635e9047a1", v1PaymentMethodId: 417 };
const instructions = `Build the producer and API consumer in a fresh checkout from their two frozen designs. Provide an executable ./build-and-run-payment that builds the components, reads case.json on stdin, sends that payment through both real components, and prints one JSON object to stdout. Send build logs to stderr.

Return {"producer": <actual producer output>, "consumer": <actual consumer response>}. Both include paymentMethodId. The consumer includes v1PaymentMethodId. A producer-owned mapping exposes v1PaymentMethodId at the producer boundary. For an adapter-owned mapping expose the UUID at that boundary and perform the lookup in the adapter. Implement the general conversion from the designs and the previously assigned mapping. Commit your build so its revision can be reviewed.\n`;

async function freeze() {
  required("url", "workspace", "reader", "producer", "consumer", "ruling", "out");
  if (values.producer === values.consumer) throw new Error("Select the two distinct component problems");
  const { hub } = connectHub(values.url);
  const actor = { workspaceId: values.workspace, agentId: values.reader };
  const problems = (await hub("listProblems", actor)).problems;
  const rows = await readJournal(hub, actor);
  const ruling = rows.find(row => row.type === "message_posted" && row.data.message.id === values.ruling);
  if (!ruling) throw new Error("The ruling must reference the visitor's recorded disposition in the problem channel");
  const channel = (await hub("readChannel", { ...actor, problemId: ruling.data.problemId })).messages;
  if (!channel.some(m => m.id === values.ruling)) throw new Error("The named ruling is absent from the channel");
  const out = resolve(values.out), packet = join(out, "builder-packet");
  const artifacts = {}, revisions = {};
  for (const role of ["producer", "consumer"]) {
    const problem = problems.find(p => p.id === values[role]);
    if (problem?.status !== "resolved" || !problem.output || !problem.assignedTo ||
        !["producer", "adapter"].includes(problem.output.v1MappingOwner) || problem.output.rulingMessageId !== values.ruling) {
      throw new Error(`The ${role} must publish its resolved design with the mapping owner and rulingMessageId`);
    }
    const published = rows.filter(row => row.type === "problem_status_changed" && row.data.problemId === problem.id && row.data.output).at(-1);
    if (!published || published.sequence <= ruling.sequence || published.actor.agentId !== problem.assignedTo ||
        !isDeepStrictEqual(published.data.output, problem.output)) throw new Error(`Cannot identify the committed ${role} design revision`);
    const confirmed = rows.find(row => row.type === "message_posted" && row.data.problemId === ruling.data.problemId &&
      row.sequence > ruling.sequence && row.actor.agentId === problem.assignedTo && row.data.message.content.includes(values.ruling));
    if (!confirmed) throw new Error(`Missing ${role} owner's confirmation of the named ruling`);
    artifacts[role] = json(problem.output);
    revisions[role] = { problemId: problem.id, agentId: problem.assignedTo, eventId: published.eventId, sequence: published.sequence,
      sha256: digest(artifacts[role]), confirmation: confirmed.data.message.id };
  }
  const owner = JSON.parse(artifacts.producer).v1MappingOwner;
  if (owner !== JSON.parse(artifacts.consumer).v1MappingOwner || revisions.producer.agentId === revisions.consumer.agentId) {
    throw new Error("Two distinct owners must confirm the same mapping decision");
  }
  await mkdir(dirname(out), { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dirname(out), ".freeze-"));
  try {
    const stagedPacket = join(staging, "builder-packet");
    await mkdir(stagedPacket, { mode: 0o700 });
    for (const role of ["producer", "consumer"]) await writeFile(join(stagedPacket, role + ".json"), artifacts[role], { mode: 0o600 });
    await writeFile(join(stagedPacket, "case.json"), json(sample), { mode: 0o600 });
    await writeFile(join(stagedPacket, "BUILD.md"), instructions, { mode: 0o600 });
    await writeFile(join(staging, "provenance.json"), json({ workspaceId: values.workspace, ruling: ruling.data.message, owner, revisions,
      caseSha256: digest(json(sample)) }), { mode: 0o600 });
    await rename(staging, out);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(packet);
}

async function check() {
  required("packet", "checkout", "out");
  const packet = await realpath(values.packet), cwd = await realpath(values.checkout);
  const provenance = JSON.parse(await readFile(join(packet, "..", "provenance.json")));
  for (const role of ["producer", "consumer"]) {
    if (digest(await readFile(join(packet, role + ".json"))) !== provenance.revisions[role].sha256) throw new Error(`Changed frozen ${role} design`);
  }
  const input = await readFile(join(packet, "case.json"));
  if (digest(input) !== provenance.caseSha256) throw new Error("The payment case has changed since the freeze");
  const expected = JSON.parse(input);
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  if (git("status", "--porcelain")) throw new Error("Commit the independent builder's changes before checking the revision");
  git("ls-files", "--error-unmatch", "build-and-run-payment");
  const builderSha = git("rev-parse", "HEAD");
  const command = "./build-and-run-payment";
  const execution = spawnSync(command, [], { cwd, input, encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
  const result = { builderSha, designRevisions: provenance.revisions, mappingOwner: provenance.owner, command,
    exitStatus: execution.status, expected, stdout: execution.stdout, stderr: execution.stderr, pass: false };
  try {
    if (execution.error || execution.status !== 0) throw execution.error ?? new Error(`Build exited ${execution.status} (${execution.signal ?? "normal exit"})`);
    const { producer, consumer } = JSON.parse(execution.stdout);
    const ownsAlias = Object.hasOwn(producer, "v1PaymentMethodId");
    if (producer.paymentMethodId !== expected.paymentMethodId || consumer.paymentMethodId !== expected.paymentMethodId ||
        consumer.v1PaymentMethodId !== expected.v1PaymentMethodId || ownsAlias !== (provenance.owner === "producer") ||
        (ownsAlias && producer.v1PaymentMethodId !== expected.v1PaymentMethodId)) throw new Error("Component boundary or v1 compatibility mismatch");
    result.pass = true;
  } catch (error) { result.failure = error.message; }
  await writeFile(resolve(values.out), json(result), { mode: 0o600, flag: "wx" });
  if (!result.pass) throw new Error(result.failure);
  console.log(json({ builderSha, mappingOwner: provenance.owner, paymentMethodId: expected.paymentMethodId,
    v1PaymentMethodId: expected.v1PaymentMethodId, report: resolve(values.out) }));
}

try {
  if (action === "freeze") await freeze();
  else if (action === "check") await check();
  else throw new Error("Use freeze or check.");
} catch (error) { console.error(error.message); process.exitCode = 1; }
