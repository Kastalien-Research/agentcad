import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./fixture.js";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.clearAllMocks());

function queries() {
  const { a, token, read } = fixture();
  a.provision();
  a.append(token("A", "host"), "project", [{ kind: "started", nonce: "a" }]);
  const reader = token("B", "reader");
  return (sql = "SELECT kind FROM events") => read(reader, "query", { sql }).items;
}

it("rejects unsupported SQL before launch and discards even valid output on a worker deadline", async () => {
  const query = queries();
  expect(() => query("PRAGMA table_list")).toThrow(/^QUERY_REJECTED$/);
  expect(spawnSync).not.toHaveBeenCalled();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // Keep the production timeout, signal and output cap. Only the worker program changes.
  const stalled = `process.stdout.write('[{"kind":"partial"}]'); setTimeout(() => {}, 5000)`;
  vi.mocked(spawnSync).mockImplementationOnce((program, _args, options) =>
    actual.spawnSync(program, ["-e", stalled], options),
  );
  expect(() => query()).toThrow(/^BUSY$/);
  expect(spawnSync).toHaveBeenCalledTimes(1);
  expect(vi.mocked(spawnSync).mock.results[0].value).toMatchObject({
    error: { code: "ETIMEDOUT" },
    stdout: '[{"kind":"partial"}]',
  });
  expect(spawnSync).toHaveBeenCalledWith(
    process.execPath,
    expect.any(Array),
    expect.objectContaining({ timeout: 500, killSignal: "SIGKILL", maxBuffer: 16 * 1024 }),
  );
  expect(query()).toEqual([{ kind: "started" }]);
});

it.each([
  ["EIO", /^UNAVAILABLE$/],
  ["ENOBUFS", /^LIMIT$/],
] as const)("withholds partial rows and diagnostics on %s", (code, reason) => {
  const query = queries();
  vi.mocked(spawnSync).mockReturnValueOnce({
    pid: 1,
    output: [],
    status: null,
    signal: "SIGKILL",
    error: Object.assign(new Error("worker details"), { code }),
    stderr: "worker details",
    stdout: '[{"kind":"partial"}]',
  });
  expect(() => query()).toThrow(reason);
  expect(spawnSync).toHaveBeenCalledTimes(1);
});
