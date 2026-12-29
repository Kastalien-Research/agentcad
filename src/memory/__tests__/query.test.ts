import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { world } from "./fixture.js";

vi.mock("node:child_process", { spy: true });
const child = await vi.importActual<typeof import("node:child_process")>("node:child_process");

// Replace only the worker program. Keep the real process, permission flags,
// input, termination signal, timeout and service API intact.
function substituteWorker(code: string) {
  const launch = vi.mocked(spawnSync).mockClear();
  launch.mockImplementationOnce((cmd, args, options) =>
    child.spawnSync(cmd, [...args.slice(0, -1), "-e", code], options),
  );
  return launch;
}

it("discards output from a timed-out worker in one attempt and keeps SQL denials distinct", () => {
  const w = world({ capture: true, bodies: true, sql: true });
  const reader = w.grant("reader", ["capture", "read"]).file;
  const { local } = w.put(reader, { text: "original" });
  const query = () => w.items(reader, "query", { sql: "SELECT count(*) AS n FROM events" });
  expect(query()).toEqual([{ n: 1 }]);
  const launch = substituteWorker(`
    process.stdout.write('{"items":[{"n":999}],"truncated":false}');
    process.stderr.write("private worker diagnostics");
    setInterval(() => {}, 1000);
  `);
  expect(query).toThrow(/^BUSY$/);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch.mock.calls[0][2]).toMatchObject({ timeout: 500, killSignal: "SIGKILL" });
  expect(launch.mock.results[0].value.error.code).toBe("ETIMEDOUT");
  expect(w.items(reader, "read", { ...local, encoding: "text" })[0].content).toBe("original");
  expect(() => w.call(reader, "query", { sql: "DELETE FROM events" })).toThrow(/^QUERY_REJECTED$/);
  expect(query()).toEqual([{ n: 1 }]);
});

it("keeps an explicit worker limit distinct from timeout and denial", () => {
  const w = world({ capture: true, bodies: true, sql: true });
  const reader = w.grant("reader", ["capture", "read"]).file;
  w.put(reader, { text: "x".repeat(256) });
  const columns = Array.from({ length: 65 }, (_, i) => "text AS value" + i);
  const sql = "SELECT " + columns.join(", ") + " FROM events";
  expect(() => w.call(reader, "query", { sql })).toThrow(/^LIMIT$/);
});

it.each([
  'process.stdout.write(\'{"items":[],"truncated":false}\'); process.exitCode = 1',
  'process.stdout.write(\'{"error":"private diagnostic"}\')',
  'process.stdout.write(\'{"items":[{"n":99}]}\')',
  'process.stdout.write("unfinished")',
])("withholds failed or malformed worker replies (%#)", (program) => {
  const w = world({ sql: true });
  const file = w.grant("reader", ["read"]).file;
  const launch = substituteWorker(program);
  expect(() => w.call(file, "query", { sql: "SELECT count(*) AS n FROM events" })).toThrow(/^UNAVAILABLE$/);
  expect(launch).toHaveBeenCalledTimes(1);
});
