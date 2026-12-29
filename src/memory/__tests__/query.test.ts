import { spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { fixture } from "./fixture.js";

vi.mock("node:child_process", async (load) => {
  const child = await load<typeof import("node:child_process")>();
  return { ...child, spawnSync: vi.fn(child.spawnSync) };
});

test("one real SQL deadline returns BUSY, preserving denials, output limits and later reads", () => {
  const f = fixture();
  try {
    const call = f.handle(f.bind("reader").profile);
    const events = Array.from({ length: 100 }, (_, n) => ({
      native: "row-" + n,
      kind: "observation",
      body: { type: "text", value: "x".repeat(256) },
    }));
    const [first] = call("batch", { events });
    const query = (sql: string) => call("query", { sql }).items;
    const count = "SELECT count(*) AS n FROM events";
    expect(query(count)).toEqual([{ n: 100 }]);
    const worker = vi.mocked(spawnSync).mockClear();
    expect(() => query("DELETE FROM events")).toThrow(/^QUERY_REJECTED$/);
    expect(worker).not.toHaveBeenCalled();
    // A permitted five-way aggregate has 10 billion matching combinations.
    const joins = ["b", "c", "d", "e"].map((alias) => " JOIN events AS " + alias + " ON a.kind=" + alias + ".kind");
    expect(() => query(count + " AS a" + joins.join(""))).toThrow(/^BUSY$/);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(worker.mock.calls[0][2]).toMatchObject({ timeout: 500, killSignal: "SIGKILL", maxBuffer: 32768 });
    expect(worker.mock.results[0].value.error.code).toBe("ETIMEDOUT");
    expect(() => query("SELECT turn_ref FROM sessions")).toThrow(/^QUERY_REJECTED$/);
    expect(() => query("SELECT text AS part1,text AS part2 FROM events")).toThrow(/^LIMIT$/);
    expect(query(count)).toEqual([{ n: 100 }]);
    expect(call("read", { ref: first.ref, encoding: "text" }).items[0].value).toBe(events[0].body.value);
  } finally {
    f.close();
  }
});

test("an interrupted worker cannot leak diagnostics or release even parseable partial rows", () => {
  const f = fixture();
  try {
    const call = f.handle(f.bind("reader").profile);
    const worker = vi.mocked(spawnSync).mockClear();
    const partial = { pid: 123, output: [], stdout: '[{"n":1}]', stderr: "worker details" };
    worker.mockReturnValueOnce({
      ...partial,
      status: 0,
      signal: null,
      error: Object.assign(new Error("worker details"), { code: "ETIMEDOUT" }),
    });
    worker.mockReturnValueOnce({ ...partial, status: null, signal: "SIGTERM" });
    worker.mockReturnValueOnce({ ...partial, status: 1, signal: null });
    worker.mockReturnValueOnce({ ...partial, status: 0, signal: null, stdout: '[{"n":' });
    const query = () => call("query", { sql: "SELECT count(*) AS n FROM events" });
    expect(query).toThrow(/^BUSY$/);
    expect(query).toThrow(/^UNAVAILABLE$/);
    expect(query).toThrow(/^UNAVAILABLE$/);
    expect(query).toThrow(/^UNAVAILABLE$/);
    expect(worker).toHaveBeenCalledTimes(4);
  } finally {
    f.close();
  }
});
