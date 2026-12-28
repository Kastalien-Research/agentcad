import { afterEach, beforeEach, expect, it } from "vitest";
import { buildCommand, createTestCell } from "../../celld/__tests__/helpers.js";
import { query } from "../../celld/domain/queries.js";
import { HUB_SDK_METHODS } from "../../code-mode/hub-sdk-methods.js";
import { hash } from "../core.js";
import { claimImporter, importPage, reconcile, type Hub } from "../hub.js";
import { fixture, type Fixture } from "./fixture.js";

let f: Fixture;
beforeEach(() => { f = fixture({ workspace: "ws-1", messenger: "coordinator" }); });
afterEach(() => f.clean());

it("posts both ways through the celld reducer, recovers a missing confirmation and never acknowledges an impact for B", async () => {
  const cell = createTestCell();
  const accept = (operation: string, actorId: string, payload: any, commandId?: string) =>
    cell.accept(buildCommand({ operation, actorId, payload, commandId, context: { teamRunId: "fixture" } })).result as any;
  accept("create_workspace", "coordinator", { name: "Test", description: "temporary" });
  for (const actor of ["A", "B"]) accept("join_workspace", actor, {});
  const problemId = accept("create_problem", "B", { title: "Invoice", description: "Work" }).problem.id;
  accept("claim_problem", "B", { problemId });
  accept("declare_work_intent", "B", { problemId, contractRefs: ["currency"], readScopes: ["invoice"],
    leaseUntil: "2099-01-01T00:00:00Z" });
  let disconnect = true;
  let loseAck = false;
  const hub: Hub = async (name, { workspaceId, agentId, command, ...args }) => {
    expect(workspaceId).toBe("ws-1");
    const op = HUB_SDK_METHODS[name];
    if (name === "postMessage" && disconnect && agentId === "B") throw new Error("offline");
    if (command) {
      const result = accept(op, String(agentId), args, (command as any).id);
      if (name === "postMessage" && loseAck) throw new Error("stored without receipt");
      return result;
    }
    const q = query(cell.state(), op, String(agentId), args as any);
    if (!q.ok) throw new Error(q.rejection.message);
    return q.result;
  };
  const a = f.bind("A", ["assign", "publish", "coordinate", "route"]);
  const b = f.bind("B", ["coordinate", "route"]);
  const coordinator = f.bind("coordinator", ["route"]);
  const route = (agent: typeof a) => reconcile(agent.profile, f.cwd, hub);
  a.one("assign", { generation: 0, work: "invoice", modules: ["bills"], channel: problemId, owner: "B" });
  a.one("stageEdition", { family: "currency", edition: "c3", body: "decimal", digest: hash("decimal"),
    suite: "proof", depends: [], property: "units" });
  b.one("reference", { family: "currency", edition: "c3", kind: "opened", work: "invoice" });
  a.one("publish", { family: "currency", edition: "c3", expected: 0, summary: "units change", scopes: ["amount"] });
  const pending = b.one("inbox");
  expect((await route(coordinator)).stored).toHaveLength(1);
  a.one("send", { review: pending.review, generation: 1, body: "Can you check the conversion?" });
  loseAck = true;
  expect((await route(a)).retry).toHaveLength(1);
  loseAck = false;
  const retry = await route(a);
  expect(retry.stored).toHaveLength(1);
  expect((await route(a)).stored).toHaveLength(0);
  const change = a.one("reviews") as any;
  expect(change.impactId).toBeTruthy();
  expect(cell.state()!.impacts[change.impactId].status).toBe("pending");
  b.one("send", { review: pending.review, generation: 1, replyTo: pending.id, disposition: "seen", body: "Seen" });
  expect((await route(b)).retry).toHaveLength(1);
  disconnect = false;
  expect((await route(b)).stored).toHaveLength(1);
  const posts = cell.state()!.channels[problemId];
  expect(posts.map(m => m.agentId)).toEqual(["coordinator", "A", "B"]);
  expect(JSON.parse(posts[2].content)).toMatchObject({ replyTo: pending.id, body: "Seen" });
  expect((a.one("reviews").messages as any[])[2].hubId).toBe(posts[2].id);
  expect(cell.state()!.impacts[change.impactId].status).toBe("pending");
});

it("imports only authorized journal metadata and atomically fences gaps, empty pages and revoked importers", async () => {
  const importer = f.bind("A", ["capture", "read", "import", "sql"], { classes: ["hub"], host: "hub" });
  const start = () => claimImporter(importer.profile, f.cwd, "source1", 58);
  const initial = start();
  const cursor = start();
  const page = (entries: number[]): Hub => async (method, args) => {
    expect(method).toBe("readWorkspaceEvents");
    expect(args.agentId).toBe("A");
    return { events: entries.map(n => ({ sequence: n, revision: 0, eventId: "event-" + n, type: "message_posted",
      data: { content: "do not publish" } })) };
  };
  const ingest = (c: typeof cursor, entries: number[]) => importPage(importer.profile, f.cwd, page(entries), c);
  await expect(ingest(initial, [59, 60])).rejects.toThrow("FENCED");
  await expect(ingest(cursor, [59, 61])).rejects.toThrow("RESYNC");
  expect(importer.call("sessions").items).toHaveLength(0);
  expect((await ingest(cursor, [])).after).toBe(58);
  const next = await ingest(cursor, [59, 60]);
  expect(next.after).toBe(60);
  await expect(ingest(cursor, [59, 60])).rejects.toThrow("FENCED");
  expect(importer.one("query", { sql: "SELECT count(*) AS n FROM events" }).n).toBe(2);
  expect(importer.call("search", { terms: ["publish"] }).items).toHaveLength(0);
  expect(() => start()).toThrow("RESYNC");
});
