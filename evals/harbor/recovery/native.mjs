// One isolated checkout and one fresh native session. No contract, graph or
// arm name enters the guest apart from the experiment's assigned prompt.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestProgram } from "../../../scripts/workers/sandvault.mjs";
import { fixture } from "../fixture.mjs";
import { effort, meter, models } from "./meter.mjs";

const allowed = path => /^(?:README\.md|audit\.json|check\.mjs|sources\/B-[0-9a-f]{10}\.json|work\/[0-9a-f]{12}\.json)$/.test(path);
const digest = value => createHash("sha256").update(value).digest("hex");
const limit = 300_000;
const abort = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => abort.abort());

async function checkout(client, files, run) {
  assert.ok(Object.hasOwn(models, client));
  const program = guestProgram(join(import.meta.dirname, "guest.mjs"));
  const { profile, sandboxed, version } = program.transport.probe(client);
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "uc-recovery-")));
  const worker = { client, cwd, id: randomUUID(), teamRunId: randomUUID() };
  try {
    worker.base = fixture(cwd, files, allowed);
    worker.checkout = (await program.transport.prepare(worker)).cwd;
    const inspect = session => program.invoke("inspect", worker, { files, session }).evidence;
    assert.deepEqual(inspect(), { withinScope: true, changes: {} });
    return await run(program, worker, inspect, { client, version, profile, sandboxed, base: worker.base });
  } finally {
    try { if (worker.checkout) program.invoke("dispose", worker, {}); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
}

async function execute({ client, files, prompt, version }, receipt) {
  const result = await checkout(client, files, async (program, worker, inspect, meta) => {
    assert.equal(version, meta.version);
    const { receive, result: telemetry } = meter(client);
    const timeout = AbortSignal.timeout(limit);
    const signal = AbortSignal.any([abort.signal, timeout]);
    const start = performance.now();
    let error;
    try {
      const response = await program.transport.run(worker, prompt, (name, data) => {
        try { receive(name, data); }
        catch (e) { error = e; abort.abort(); }
      }, signal);
      assert.equal(response.session, telemetry.session);
      assert.equal(response.model, models[client]);
      for (const key of ["input", "cached", "output"]) assert.equal(response.usage[key], telemetry.usage[key]);
      telemetry.tools = response.tools;
    } catch (e) {
      if (!timeout.aborted || abort.signal.aborted) {
        writeFileSync(receipt + ".partial", JSON.stringify(telemetry), { flag: "wx", mode: 0o600 });
        throw error || e;
      }
    }
    const ms = Math.round(performance.now() - start);
    assert.ok(telemetry.session && telemetry.requests.length, "Missing native metering");
    const submission = inspect(telemetry.session);
    if (timeout.aborted) submission.withinScope = false;
    return { ...meta, tools: null, ...telemetry, objective: digest(prompt), limit, ms, timeout: timeout.aborted, submission };
  });
  // Absence of a receipt after teardown is an infrastructure failure.
  writeFileSync(receipt, JSON.stringify({ ...result, cleaned: true }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Requires macOS on Apple Silicon");
if (process.argv[2] === "preflight") {
  for (const client of Object.keys(models)) {
    const info = await checkout(client, { "README.md": "Empty fixture. No assignment.\n" }, async (program, w, inspect, meta) => {
      const { evidence } = program.invoke("preflight", w, { client });
      assert.deepEqual(evidence, { model: models[client], effort });
      assert.deepEqual(inspect(), { withinScope: true, changes: {} });
      return { ...meta, ...evidence };
    });
    console.log(JSON.stringify(info));
  }
} else {
  assert.equal(process.argv[2], "live");
  await execute(JSON.parse(readFileSync(0, "utf8")), process.argv[3]);
}
