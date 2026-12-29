import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./memory-fixture.mjs";
import { listen } from "../memory/broker.mjs";
import { memory } from "../memory/service.mjs";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";

const params = {
  sql: "SELECT ref,text FROM events WHERE kind=? ORDER BY ordinal LIMIT 12",
  bindings: ["returned"],
};

test("SQL termination survives the socket without returning partial data or retrying a statement", async (t) => {
  const f = fixture(t);
  const actor = f.client();
  const { ref } = actor.capture("event", { kind: "returned", text: "approved" });
  const stop = await listen(f.home, { archive: memory(), clock: f.clock });
  const reader = { token: actor.token, socket: join(f.home, "broker.sock") };
  const execute = (input = params) => call(reader, "query", input);
  let starts = 0;
  let substitute;
  const spawn = childProcess.spawnSync;
  const supervisor = t.mock.method(childProcess, "spawnSync", (program, args, options) => {
    if (program !== "python3" || !args.includes(join(import.meta.dirname, "../memory/reader.py")))
      return spawn(program, args, options);
    starts++;
    assert.equal(options.timeout, 500);
    assert.equal(options.killSignal, "SIGKILL");
    if (!substitute) return spawn(program, args, options);
    // Exercise real process termination with the broker's existing limits.
    return spawn(program, ["-I", "-B", "-S", "-c", substitute], options);
  });
  syncBuiltinESMExports();
  try {
    const healthy = async () => {
      const result = await execute();
      assert.equal(result.stopReason, "complete");
      assert.deepEqual(result.items, [{ ref, text: "approved" }]);
    };
    await healthy();
    const cases = [
      [undefined, "QUERY_REJECTED", "QUERY_REJECTED"],
      ["import time; time.sleep(3)", "BUSY", "QUERY_TIMEOUT"],
      ["import signal; signal.setitimer(signal.ITIMER_PROF, .100)\nwhile True: pass", "BUSY", "QUERY_CPU_TIMEOUT"],
      ["import sys; sys.exit(1)", "UNAVAILABLE", "QUERY_WORKER_FAILED"],
      ["pass", "UNAVAILABLE", "QUERY_WORKER_FAILED"],
      ["print('invalid')", "UNAVAILABLE", "QUERY_WORKER_FAILED"],
    ];
    for (const [program, code, message] of cases) {
      const before = starts;
      // No partial or apparent success even if a faulty child writes rows before it stops.
      substitute = program && "import sys; sys.stdin.buffer.read(); print('[]',flush=True)\n" + program;
      const input = program ? params : { sql: "SELECT * FROM sqlite_master" };
      await assert.rejects(execute(input), { code, message, stopReason: message });
      assert.equal(starts, before + 1);
      assert.equal((await call(reader, "read", { ref, encoding: "text" })).items[0].data, "approved");
    }
    substitute = undefined;
    await healthy();
  } finally {
    supervisor.mock.restore();
    syncBuiltinESMExports();
    await stop();
  }
});

test("the worker stops oversized results and expensive joins without a partial aggregate", (t) => {
  const actor = fixture(t).client();
  for (let i = 0; i < 51; i++) actor.capture("item" + i, { private: true });
  const run = (sql) => actor("query", { sql });
  assert.throws(() => run("SELECT ref FROM events"), /QUERY_OUTPUT_LIMIT/);
  assert.throws(
    () => run("SELECT count(*) FROM events a JOIN events b JOIN events c JOIN events d"),
    /QUERY_INSTRUCTION_LIMIT/,
  );
  assert.equal(run("SELECT count(*) AS total FROM events").items[0].total, 51);
});
