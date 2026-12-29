import { expect, test } from "vitest";
import { buildCommand, createTestCell } from "../../celld/__tests__/helpers.js";
import { query } from "../../celld/domain/queries.js";
import { relay } from "../relay.js";
import { fixture, policy } from "./fixture.js";
import { observeHook } from "../host.js";

const hub = {
  workspaceId: "ws-1",
  teamRunId: "r1",
  noticeAgent: "notice",
  url: "http://127.0.0.1:1731/mcp/modern",
};

test("published disjoint files create a real impact, channel recovery reads exact producer and recipient IDs", async () => {
  const f = fixture({ features: ["coordination"], hub });
  try {
    const cell = createTestCell();
    const execute = (operation: string, actorId: string, payload = {}, commandId?: string) =>
      cell.accept(buildCommand({ operation, actorId, payload, context: { teamRunId: hub.teamRunId }, commandId }))
        .result;
    execute("create_workspace", "alice", { name: "team", description: "synthetic" });
    execute("join_workspace", "bob");
    const problem = execute("create_problem", "alice", { title: "Invoices", description: "Consumer" });
    const task = problem.problem.id;
    execute("claim_problem", "bob", { problemId: task });
    execute("declare_work_intent", "bob", {
      problemId: task,
      readScopes: ["invoices"],
      writeScopes: [],
      contractRefs: ["currency"],
      assumptionIds: [],
      leaseUntil: "2030-01-01T00:00:00Z",
    });
    const a = f.bind("a", { hubAgent: "alice", roles: ["coordinate", "assign", "gateway", "publish"] });
    const b = f.bind("b", { hubAgent: "bob", roles: ["coordinate", "gateway"] });
    const producer = f.handle(a.profile);
    const consumer = f.handle(b.profile);
    producer("reviewAssign", { task, owner: "b", expected: 0, modules: ["invoice"] });
    producer("reviewFamily", { family: "currency", owner: "a", suite: "units" });
    producer("reviewStageEdition", { family: "currency", edition: "c2", bytes: "decimal" });
    const change = producer("reviewPublish", {
      family: "currency",
      edition: "c2",
      expected: 0,
      delta: {
        summary: "Different semantic unit",
        scopes: ["pricing"],
        check: "Inspect scale",
        opening: "Can the invoice consumer use decimals?",
      },
    });
    expect(change.affected).toEqual([]);
    let drop = true;
    const port = async (method: string, { agentId, workspaceId, command, ...payload }) => {
      expect(workspaceId).toBe(hub.workspaceId);
      const operation = method.replace(/[A-Z]/g, (x) => "_" + x.toLowerCase());
      if (command) {
        const result = execute(operation, agentId, payload, command.id);
        if (operation === "post_message" && drop) {
          drop = false;
          throw Error("lost reply");
        }
        return result;
      }
      const data = query(cell.state(), operation, agentId, payload);
      if (!data.ok) throw Error("unexpected denied query");
      return data.result;
    };
    await expect(relay(a.profile, port)).rejects.toThrow("lost reply");
    const posted = await relay(a.profile, port);
    expect(posted.stored).toHaveLength(1);
    const request = consumer("reviewPoll").waiting[0];
    const exchange = consumer("reviewChannel", { exchange: request.exchange });
    expect(exchange.impactLinks).toHaveLength(1);
    expect(exchange.impactLinks[0].reason).toContain("contractRef");
    consumer("reviewReply", { request: request.request, message: "Seen" });
    expect((await relay(b.profile, port)).stored).toHaveLength(1);
    expect((await relay(b.profile, port)).stored).toEqual([]);
    expect(cell.state()?.channels[task].map((p) => p.agentId)).toEqual(["alice", "bob"]);
    expect(cell.state()?.channels[task][0].content).toContain(request.request);
    expect(cell.state()?.channels[task][1].content).toContain(request.request);
    expect(Object.values(cell.state()!.impacts)[0].status).toBe("pending");
    expect(producer("reviewChannel", { exchange: request.exchange }).actionVerified).toBe(false);
  } finally {
    f.close();
  }
});

test("journal import fences writers, refuses rewind, holes and changed duplicates, preserves metadata only", () => {
  const f = fixture({ hub, features: [...policy.features, "backfill"] });
  try {
    const a = f.handle(f.bind("importer").profile);
    const base = { workspace: hub.workspaceId, sourceEpoch: "source" };
    const feed = a("startFeed", { ...base, expected: 0, after: 58, head: 61 });
    const event = (sequence: number) => ({ sequence, eventId: "evt" + sequence, type: "work_change_recorded" });
    const page = (events: unknown[], fence = feed.fence, head = 61) =>
      a("importPage", { ...base, fence, events, head });
    expect(() => page([event(59), event(61)])).toThrow("RESYNC");
    expect(page([]).after).toBe(58);
    expect(page([event(59), event(60)]).after).toBe(60);
    expect(page([event(59), event(60)]).after).toBe(60);
    expect(() => page([{ ...event(59), eventId: "another" }])).toThrow("KEY_REUSED");
    expect(() => page([], 1, 58)).toThrow("FENCED");
    const next = a("startFeed", { ...base, after: 60, head: 61, expected: 1 });
    expect(() => page([event(61)])).toThrow("FENCED");
    expect(page([event(61)], next.fence).coverage).toBe("closed metadata interval");
    expect(
      a("query", { sql: "SELECT count(*) AS n FROM events WHERE kind=?", bindings: ["journal"] }).items[0].n
    ).toBe(3);
  } finally {
    f.close();
  }
});

test("hook observer never treats a proposal as execution and ignores arbitrary tool or wiki text", () => {
  const f = fixture();
  try {
    const a = f.bind("unassigned", {
      host: "claude",
      task: undefined,
      destination: "host",
      roles: ["capture", "read", "executor"],
    });
    const hook = {
      cwd: f.worktree,
      session_id: "unassigned-session",
      tool_use_id: "e1",
      turn_id: "t1",
      tool_name: "Bash",
      hook_event_name: "PreToolUse",
      tool_input: { command: "echo SECRET" },
      tool_response: "SECRET",
    };
    observeHook(a.profile, hook, "start");
    const read = f.handle(a.profile);
    expect(read("query", { sql: "SELECT result,grounding_status FROM actions" }).items[0]).toEqual({
      result: "unknown",
      grounding_status: "unreported",
    });
    expect(read("search", { terms: ["SECRET"] }).items).toEqual([]);
    observeHook(a.profile, { ...hook, hook_event_name: "PostToolUseFailure" }, "finish");
    expect(read("query", { sql: "SELECT result FROM actions" }).items[0].result).toBe("failure");
    expect(() => observeHook(a.profile, { ...hook, agent_id: "other" }, "other")).toThrow("FENCED");
  } finally {
    f.close();
  }
});

test.each(["codex", "claude"])(
  "unassigned %s observer separates held calls, nested proposals, returns and session boundaries",
  (host) => {
    const kinds = ["opened", "proposal", "returned", "stopped", "closed"];
    const f = fixture({
      features: ["capture", "host", "share", "team", "sql"],
      classes: [],
      admit: kinds,
      standing: kinds,
    });
    try {
      const a = f.bind("observer", {
        host,
        destination: "host",
        task: undefined,
        classes: [],
        roles: ["capture"],
        standing: kinds,
        audiences: ["private"],
      });
      const b = f.handle(f.bind("successor", { roles: ["read"], audiences: ["project"] }).profile);
      const notify = (name: string, raw = {}) =>
        observeHook(
          a.profile,
          { cwd: f.worktree, session_id: "observer-session", hook_event_name: name, ...raw },
          name
        );
      notify("SessionStart");
      notify("PreToolUse", { tool_use_id: "shell", tool_name: "Bash", tool_input: { command: "never copy this" } });
      if (host === "codex")
        notify("PreToolUse", { tool_use_id: "patch", tool_name: "apply_patch", parent_tool_use_id: "shell" });
      notify("PreToolUse", { tool_use_id: "natural", tool_name: "Read" });
      notify("PostToolUse", { tool_use_id: "natural", tool_response: "never copy this" });
      notify("Stop");
      const sessions = () => b("sessions", {}, "project").items;
      expect(sessions()[0]).toMatchObject({ task_ref: null, coverage: "partial", closed: null });
      expect(b("turns", { session: sessions()[0].session_ref }, "project").items).toEqual([]);
      const actions = b("query", { sql: "SELECT result FROM actions" }, "project").items;
      expect(actions).toHaveLength(host === "codex" ? 3 : 2);
      expect(actions.every((r) => r.result === "unknown")).toBe(true);
      const parent = b(
        "query",
        { sql: "SELECT parent_call_ref FROM events WHERE call_ref=?", bindings: ["patch"] },
        "project"
      ).items;
      expect(parent).toEqual(host === "codex" ? [{ parent_call_ref: "shell" }] : []);
      notify("SessionEnd");
      expect(sessions()[0].closed).toEqual(expect.any(Number));
      expect(sessions()[0].coverage).toBe("partial");
      expect(b("search", { terms: ["never"] }, "project").items).toEqual([]);
    } finally {
      f.close();
    }
  }
);
