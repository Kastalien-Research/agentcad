#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { connectHub, readJournal } from "../../plugins/agentcad-impact/hub.mjs";

const options = Object.fromEntries(["url", "workspace", "reader", "producer", "consumer", "ruling", "out"].map(key => [key, { type: "string" }]));
const { values, positionals: [action] } = parseArgs({ options, allowPositionals: true });
const required = (...keys) => { for (const key of keys) if (!values[key]?.trim()) throw new Error(`Missing --${key}`); };
const json = value => JSON.stringify(value, null, 2) + "\n";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const sample = { paymentMethodId: "018f47a2-7b10-7c91-9adb-2f635e9047a1", v1PaymentMethodId: 417 };
const instructions = `Build the producer and API consumer in a fresh checkout from their two frozen designs. Provide an executable ./build-and-run-payment that builds the components, reads case.json on stdin, sends that payment through both real components, and prints one JSON object to stdout. Send build logs to stderr.

Return {"producer": <actual producer output>, "consumer": <actual consumer response>}. Both include paymentMethodId. The consumer includes v1PaymentMethodId. A producer-owned mapping exposes v1PaymentMethodId at the producer boundary. For an adapter-owned mapping expose the UUID at that boundary and perform the lookup in the adapter. Implement the general conversion from the designs and the previously assigned mapping.\n`;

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

try {
  if (action === "freeze") await freeze();
  else throw new Error("Use freeze to export the designs for the builder.");
} catch (error) { console.error(error.message); process.exitCode = 1; }
