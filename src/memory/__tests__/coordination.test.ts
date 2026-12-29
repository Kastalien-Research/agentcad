import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha } from "../common.js";
import { scenario } from "./fixture.js";
import { flushHub, importPage, inspectImpact, disposition } from "../hub.js";
import type { Hub } from "../hub.js";
import { buildCommand, createTestCell } from "../../celld/__tests__/helpers.js";
import { query } from "../../celld/domain/queries.js";
import { HUB_SDK_METHODS } from "../../code-mode/hub-sdk-methods.js";

function fixture(t: { onTestFinished: (fn: () => void) => unknown }) {
  const s = scenario({ features: ["coordinate"] });
  t.onTestFinished(s.dispose);
  const { owner, act, issue } = s;
  const a = issue("a", ["producer", "coordinate"]);
  const b = issue("b", ["coordinate"]);
  const d = issue("d", ["coordinate"]);
  const assign = (work: string, assigned: string, generation = 0) =>
    act(owner, "assign", { work, owner: assigned, channel: work + "-channel", generation, modules: [work] });
  assign("invoice", "b");
  assign("control", "d");
  const family = (name: string) =>
    act(owner, "createFamily", { family: name, owner: "a", suite: "units", modules: ["pricing"] });
  family("currency");
  const stage = (edition: string, artifact: string, family = "currency", depends: object[] = []) =>
    act(a, "stageEdition", {
      edition,
      artifact,
      family,
      media: "text/plain",
      suite: "units",
      depends,
      properties: ["amount"],
    });
  const publish = (edition: string, expectedSerial: number, family = "currency", extras: object = {}) =>
    act(a, "publish", { edition, expectedSerial, family, reason: "units change", ...extras });
  const c2 = stage("c2", "cents");
  publish("c2", 0);
  const c3 = stage("c3", "decimal");
  const use = () =>
    act(b, "depend", {
      work: "invoice",
      generation: 1,
      basis: "opened",
      family: "currency",
      edition: "c2",
      property: "amount",
    });
  return { ...s, a, b, d, assign, family, stage, publish, c2, c3, use };
}
describe("two-way requests without optional history", () => {
  it("notifies possible users immediately, coalesces retries, and separates seen from action and producer contact", (t) => {
    const { act, a, b, d, use, publish, tick } = fixture(t);
    use();
    const publication = publish("c3", 1);
    expect(publication.affected).toHaveLength(1);
    const { exchange, request } = publication.affected[0];
    const thread = () => act(a, "thread", { exchange });
    expect(thread().contactLatencyMs).toBeNull();
    expect(thread().posts[0].sender).toBe("workspace");
    expect(thread().posts[0].body).toContain("possible opened");
    expect(act(d, "dispatch")).toHaveLength(0);
    expect(() => act(d, "respond", { request, kind: "seen", body: "seen" })).toThrow("UNAVAILABLE");
    const dispatch = () => {
      const signal = act(b, "dispatch")[0];
      act(b, "transport", { signal: signal.id, status: "delivered" });
      return signal;
    };
    expect(dispatch()).toMatchObject({ message: request, slot: 0 });
    tick(30000);
    expect(dispatch().slot).toBe(1);
    tick(30000);
    expect(dispatch().slot).toBe(2);
    tick(5000);
    expect(act(b, "respond", { request, kind: "seen", body: "Seen" })).toMatchObject({
      action: "unknown",
      impactDisposition: null,
    });
    expect(act(a, "dispatch")[0].body).toBe("Seen");
    tick(30000);
    expect(act(b, "dispatch")).toHaveLength(0);
    const contact = act(a, "contact", { exchange, body: "Please keep c2 for now" });
    expect(contact.request).toBe(request);
    expect(thread().contactLatencyMs).toBe(95000);
    expect(thread().posts.filter((m: any) => m.ask)).toHaveLength(1);
    expect(thread().exchange.outcome).toBeNull();
  });
  it("allows advance outreach and a reverse question with a fresh reminder schedule", (t) => {
    const { act, a, b, use, publish, tick } = fixture(t);
    use();
    const p = act(a, "propose", {
      family: "currency",
      edition: "c3",
      expectedSerial: 1,
      reason: "units change",
      contact: "Ready?",
    });
    tick(6000);
    const target = publish("c3", 1, "currency", { proposal: p.publication.id }).affected[0];
    expect(target.request).toBe(p.affected[0].request);
    const x = { exchange: target.exchange };
    expect(act(a, "thread", x).contactLatencyMs).toBe(-6000);
    const reply = act(
      b,
      "respond",
      { request: target.request, kind: "counterproposal", body: "Thursday", question: "Can Friday work?" },
      "counter",
    );
    const signals = act(a, "dispatch");
    expect(signals.some((sig: any) => sig.message === reply.question)).toBe(true);
    tick(65000);
    expect(
      act(a, "dispatch")
        .filter((sig: any) => sig.message === reply.question)
        .map((sig: any) => sig.slot),
    ).toEqual([2]);
    const seen = act(a, "respond", { request: reply.question, kind: "answer", body: "Friday works." });
    expect(seen.question).toBeNull();
    tick(30000);
    expect(act(a, "dispatch").filter((sig: any) => sig.message === reply.question)).toHaveLength(0);
    expect(act(b, "thread", x).posts.at(-1).body).toBe("Friday works.");
    expect(() => act(a, "respond", { request: reply.question, kind: "answer", body: "Again." })).toThrow(
      "FENCED",
    );
  });
  it("retains unanswered reviews when timers expire and transfers them to the next assignment", (t) => {
    const { act, a, b, d, use, publish, assign, tick } = fixture(t);
    use();
    const old = publish("c3", 1).affected[0];
    tick(125000);
    expect(act(b, "dispatch")).toHaveLength(0);
    expect(act(b, "inbox")[0].acked).toBeNull();
    assign("invoice", "d", 1);
    expect(() => act(b, "respond", { request: old.request, kind: "seen", body: "I saw it." })).toThrow(
      "FENCED",
    );
    const current = act(d, "inbox")[0];
    expect(current.id).not.toBe(old.request);
    expect(
      act(d, "respond", { request: current.id, kind: "not_applicable", body: "Only names" })
        .impactDisposition,
    ).toBeNull();
    expect(act(a, "thread", { exchange: current.exchange_id }).posts[0].disposition).toBe("not_applicable");
  });
  it("keeps negotiated terms open across disagreement and treats escalation separately from a ruling", (t) => {
    const { act, a, b, owner, use, publish } = fixture(t);
    use();
    const question = publish("c3", 1).affected[0];
    const exchange = question.exchange;
    const confirm = (actor: typeof a, body: string) => act(actor, "confirm", { exchange, body });
    expect(confirm(a, "Friday").agreed).toBe(false);
    expect(confirm(b, "Monday").agreed).toBe(false);
    expect(act(b, "thread", { exchange }).exchange.outcome).toBeNull();
    expect(confirm(a, "Monday")).toMatchObject({ agreed: true, action: "unknown" });
    const held = act(a, "ask", { work: "invoice", generation: 1, change: "other", body: "Which units?" });
    const issue = { exchange: held.exchange, body: "Owner required" };
    expect(act(b, "escalate", issue).escalation).toBeDefined();
    expect(() => act(a, "rule", issue)).toThrow("UNAUTHENTICATED");
    const ruling = act(owner, "rule", { exchange: held.exchange, body: "Use cents" });
    expect(act(b, "thread", { exchange: held.exchange }).exchange.outcome).toBe(ruling.outcome);
    expect(act(b, "inbox").some((m: any) => m.body.includes("Use cents") && m.sender === "workspace")).toBe(
      true,
    );
  });
  it("reissues unresolved source revisions across reassignment without transferring an acknowledgment", (t) => {
    const { act, b, d, assign, use, publish, tick } = fixture(t);
    use();
    publish("c3", 1);
    const check = (actor: typeof b, assignment: number) =>
      act(actor, "checkReferences", { work: "invoice", assignment }).entries[0];
    expect(check(b, 1).pending).toHaveLength(2);
    tick(125000);
    expect(act(b, "inbox")[0].status).toBe("unacknowledged");
    assign("invoice", "d", 1);
    expect(check(d, 2).pending).toHaveLength(2);
    expect(check(d, 2).revisions).toHaveLength(0);
    expect(() => check(b, 1)).toThrow("FENCED");
  });
  it("detects draft drift and processes an intervening reversal without a Hub report", (t) => {
    const { act, b, use, tree, owner } = fixture(t);
    use();
    const update = (value: string) => writeFileSync(join(tree, "units"), value);
    update("cents");
    act(owner, "trackFile", { family: "currency", file: "units" });
    const poll = () => act(b, "checkReferences", { work: "invoice", assignment: 1 }).entries[0];
    expect(poll().checked).toBe(1);
    update("decimal");
    expect(poll().revisions[0].kind).toBe("drift");
    update("cents");
    expect(poll().checked).toBe(3);
    expect(poll().revisions).toHaveLength(0);
    const review = (serial: number) =>
      act(b, "reviewRevision", {
        work: "invoice",
        assignment: 1,
        family: "currency",
        serial,
        disposition: "remain pinned",
      });
    expect(review(3).reviewed).toBe(0);
    expect(review(1).reviewed).toBe(1);
    expect(review(2).reviewed).toBe(3);
  });
});

describe("sealed editions", () => {
  it("keeps a pin across publication and rejects mixed input, stale activation and withdrawn editions", (t) => {
    const { act, a, b, publish, family, stage, c2, c3 } = fixture(t);
    family("invoice");
    stage("i4", "minor", "invoice", [c2]);
    publish("i4", 0, "invoice");
    const base = {
      work: "invoice",
      assignment: 1,
      snapshot: "tree",
      environment: "node",
      roots: [{ family: "invoice", expectedSerial: 1 }],
    };
    const old = act(b, "seal", base, "seal");
    expect(act(b, "seal", base, "seal")).toEqual(old);
    expect(() => act(b, "seal", { ...base, environment: "other" }, "seal")).toThrow("KEY_REUSED");
    const adopt = { work: "invoice", run: old.run, generation: 0 };
    expect(act(b, "adopt", adopt).generation).toBe(1);
    publish("c3", 1);
    expect(() => publish("c2", 1)).toThrow("HEAD_MOVED");
    expect(act(b, "manifest", { run: old.run }).digest).toBe(old.digest);
    expect(() =>
      act(b, "seal", { ...base, roots: [...base.roots, { family: "currency", edition: "c3" }] }),
    ).toThrow("MIXED_PINS");
    stage("i5", "major", "invoice", [c3]);
    publish("i5", 1, "invoice");
    expect(() => act(b, "seal", base)).toThrow("HEAD_MOVED");
    const renewed = act(b, "seal", {
      ...base,
      parent: old.run,
      roots: [{ family: "invoice", expectedSerial: 2 }],
    });
    const result = act(b, "adopt", { ...adopt, run: renewed.run, generation: 1 });
    expect(result.recheck).toEqual(["currency", "invoice"]);
    expect(() => act(b, "adopt", adopt)).toThrow("FENCED");
    act(a, "withdraw", { edition: "c2", reason: "incorrect" });
    expect(() => act(b, "seal", { ...base, roots: [{ family: "invoice", edition: "i4" }] })).toThrow(
      "UNAVAILABLE",
    );
    expect(act(b, "manifest", { run: old.run }).manifest.pins[0].edition).toBe("c2");
  });
  it("requires witnessed reads, executable digest checks, current authority and fresh release evidence", (t) => {
    const { act, a, b, owner, tree, issue, publish, c2 } = fixture(t);
    const sealed = act(b, "seal", {
      work: "invoice",
      assignment: 1,
      snapshot: "tree",
      environment: "node",
      roots: [{ family: "currency", expectedSerial: 1 }],
    });
    const initial = { work: "invoice", run: sealed.run, generation: 0 };
    act(b, "adopt", initial);
    const active = { ...initial, generation: 1 };
    const runner = issue("runner", ["runner"], {
      run: sealed.run,
      task: "invoice",
      snapshot: "tree",
      environment: "node",
    });
    const verifier = issue("validator", ["verifier"]);
    const control = issue("governance", ["witness"]);
    const release = issue("publisher", ["release"]);
    const loaded = act(runner, "loadInputs", active);
    expect(Buffer.from(loaded.inputs[0].bytes, "base64").toString()).toBe("cents");
    const input = { ...active, manifestDigest: sealed.digest, reads: [{ edition: "c2", digest: c2.digest }] };
    expect(() => act(b, "attestConsumption", input)).toThrow("UNAUTHENTICATED");
    expect(() => act(runner, "attestConsumption", { ...input, reads: [] })).toThrow("MIXED_PINS");
    const { receipt } = act(runner, "attestConsumption", input);
    act(owner, "setTarget", {
      work: "invoice",
      target: "release",
      output: "actual",
      digest: sha("12.50"),
      editions: ["c2"],
      suites: ["units"],
    });
    writeFileSync(join(tree, "actual"), "0.125");
    const details = { ...active, consumption: receipt, target: "release" };
    const verify = () => act(verifier, "verifyOutput", details);
    expect(verify).toThrow("INCOMPATIBLE");
    writeFileSync(join(tree, "actual"), "12.50");
    expect(verify).toThrow("UNAVAILABLE");
    act(control, "authorizeRelease", {
      ...active,
      evidence: "review",
      governance: true,
      coverage: true,
      impactsClear: true,
    });
    const proof = verify().verification;
    const accept = (verification: string) => act(release, "commitAcceptance", { ...details, verification });
    expect(accept(proof).contractEvidence.actual).toBe(sha("12.50"));
    publish("c3", 1);
    expect(() => accept(proof)).toThrow("INCOMPLETE");
    act(b, "checkReferences", { work: "invoice", assignment: 1 });
    act(b, "reviewRevision", {
      work: "invoice",
      assignment: 1,
      family: "currency",
      serial: 2,
      disposition: "c2 supported",
    });
    expect(() => accept(proof)).toThrow("FENCED");
    const fresh = verify().verification;
    act(a, "withdraw", { edition: "c2", reason: "withdrawn" });
    expect(() => accept(fresh)).toThrow("UNAVAILABLE");
  });
});

describe("existing Hub bridge", () => {
  it("posts and reads back both authors through the celld reducer and reconciles a lost post receipt", async (t) => {
    const s = scenario({ features: ["coordinate"] });
    t.onTestFinished(s.dispose);
    const { act, issue, owner } = s;
    const cell = createTestCell();
    const operation = (operation: string, actorId: string, payload: any, commandId?: string) =>
      cell.accept(buildCommand({ operation, actorId, payload, commandId, context: { teamRunId: "run" } }))
        .result;
    operation("create_workspace", "pa", { name: "Fixture", description: "No network" });
    operation("join_workspace", "pb", {});
    const channel = (
      operation("create_problem", "pb", { title: "Invoice", description: "Convert units" }).problem as any
    ).id;
    operation("claim_problem", "pb", { problemId: channel });
    operation("declare_work_intent", "pb", {
      problemId: channel,
      contractRefs: ["currency"],
      leaseUntil: "2099-01-01T00:00:00Z",
    });
    const a = issue("a", ["coordinate", "producer"], { workspace: "ws-1", hubAgent: "pa" });
    const b = issue("b", ["coordinate"], { workspace: "ws-1", hubAgent: "pb" });
    act(owner, "assign", { work: "invoice", generation: 0, owner: "b", modules: ["invoice"], channel });
    act(owner, "createFamily", { family: "currency", owner: "a", suite: "units" });
    act(b, "depend", {
      work: "invoice",
      generation: 1,
      basis: "opened",
      family: "currency",
      property: "unit",
    });
    act(a, "stageEdition", {
      edition: "c2",
      family: "currency",
      suite: "units",
      artifact: "cents",
      properties: ["unit"],
      media: "text/plain",
    });
    const result = act(a, "publish", {
      edition: "c2",
      family: "currency",
      reason: "new unit",
      expectedSerial: 0,
      contact: "Check amounts",
    });
    let fail = true;
    const hub: Hub = async (method, args: any) => {
      expect(args.workspaceId).toBe("ws-1");
      if (method === "readWorkspaceEvents")
        return { events: cell.events().map((e, i) => ({ ...e, sequence: i + 1, eventId: "e" + i })) };
      if (args.command) {
        const saved = operation(HUB_SDK_METHODS[method], args.agentId, args, args.command.id);
        if (fail && method === "postMessage") {
          fail = false;
          throw Error("receipt lost");
        }
        return saved;
      }
      const data = query(cell.state(), HUB_SDK_METHODS[method], args.agentId, args);
      if (!data.ok) throw Error(data.rejection.code);
      return data.result;
    };
    expect((await flushHub(a, hub)).map((r) => r.stored)).toEqual([true, false]);
    expect((await flushHub(a, hub)).map((r) => r.stored)).toEqual([true]);
    const request = result.affected[0].request;
    act(b, "respond", { request, body: "Seen", kind: "seen" });
    expect((await flushHub(b, hub))[0].stored).toBe(true);
    expect(cell.state()!.channels[channel].map((m) => m.agentId)).toEqual(["pa", "pb"]);
    const impact = Object.values(cell.state()!.impacts)[0];
    expect(impact.status).toBe("pending");
    expect((await inspectImpact(b, hub, impact.impactId))!.change.summary).toBe("new unit");
    await disposition(b, hub, {
      impactId: impact.impactId,
      disposition: "accepted",
      note: "units reviewed",
      requestId: "ack",
    });
    expect(Object.values(cell.state()!.impacts)[0].status).toBe("acknowledged");
  });
  it("imports contiguous membership-scoped journal metadata and rolls back holes and changed duplicates", async (t) => {
    const s = scenario({ features: ["capture", "import", "query"] });
    t.onTestFinished(s.dispose);
    const a = s.issue("a", ["read", "importer"], {
      workspace: "w",
      hubAgent: "a",
      journal: { issuer: "epoch", startAfter: 58, types: ["impact_detected"] },
    });
    const row = (sequence: number) => ({
      sequence,
      eventId: "e" + sequence,
      type: "impact_detected",
      data: { message: "must never persist" },
    });
    const run = (events: unknown[]) =>
      importPage(a, async (name, args) => {
        expect(name).toBe("readWorkspaceEvents");
        expect(args.agentId).toBe("a");
        return { events, coordination: { revision: 0 } };
      });
    expect((await run([row(59), row(60)])).position).toBe(60);
    expect((await run([])).position).toBe(60);
    await expect(run([row(61), row(63)])).rejects.toThrow("RESYNC");
    expect((await run([row(60)])).position).toBe(60);
    await expect(run([{ ...row(60), type: "unrecognized" }])).rejects.toThrow("RESYNC");
    expect(s.act(a, "query", { sql: "SELECT count(*) AS n FROM events" }).items).toEqual([{ n: 2 }]);
  });
});
