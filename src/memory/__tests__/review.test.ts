import { expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.js";
import { Desk, sha, uuid } from "../base.js";
import { Reviews } from "../review.js";
import { Delivery, HubBridge, type Hub } from "../hub.js";
import { buildCommand, createTestCell } from "../../celld/__tests__/helpers.js";
import { query } from "../../celld/domain/queries.js";

function setup() {
  const f = fixture(["coordination", "registry"]);
  const { r, reg, token, clock } = f;
  const A = token("alice", "publisher"),
    B = token("bob", "reporter"),
    C = token("coordinator", "coordinator");
  r.assign(C, uuid(), {
    owner: "bob",
    task: "invoice",
    modules: ["billing"],
    channel: "prob:invoice",
    scopes: ["src/invoice"],
    assumptions: ["currency"],
    lease: clock() + 10,
  });
  r.assign(C, uuid(), {
    owner: "unrelated",
    task: "control",
    modules: ["control"],
    channel: "prob:control",
    scopes: ["src/control"],
  });
  reg.create(A, uuid(), { family: "price", suite: "units" });
  function edition(edition: string, content: string, family = "price", depends: string[] = []) {
    return reg.stageEdition(A, uuid(), {
      family,
      edition,
      format: 1,
      media: "text/plain",
      content,
      semantics: content,
      depends,
      tests: ["error", "unit"],
    });
  }
  function publication(edition: string, expectedSerial: number, family = "price") {
    return {
      family,
      edition,
      publication: "release-" + edition,
      expectedSerial,
      reason: "New " + edition,
      property: "unit",
      modules: ["price"],
    };
  }
  const c2 = edition("c2", "minor units");
  reg.publish(A, uuid(), publication("c2", 0));
  const c3 = edition("c3", "decimal units");
  const opening = () =>
    r.reference(token("bob", "host"), uuid(), {
      task: "invoice",
      family: "price",
      edition: "c2",
      property: "field unknown",
      kind: "opened",
    });
  return { ...f, A, B, C, c2, c3, edition, publication, opening };
}
it("publishes with archive disabled, pings a possible user immediately, retries only unacknowledged recipients across restart", async () => {
  const { d, reg, r, A, B, C, token, publication, tick, clock, opening } = setup();
  opening();
  tick(20); // expired intent cannot erase historical reference use
  const sent: string[] = [];
  const sender = new Delivery(r, C, async (p) => {
    sent.push(p.message + ":" + p.interval);
  });
  const { result } = await sender.dispatch(() => reg.publish(A, "publication", publication("c3", 1)));
  expect(result.targets).toHaveLength(1);
  const [target] = result.targets;
  expect(target).toMatchObject({ level: "possible", owner: "bob", channel: "prob:invoice" });
  const request = target.request!;
  expect(sent).toEqual([request + ":0"]);
  expect(r.channel(A, target.exchange).outreachMs).toBeNull();
  expect(r.inbox(token("unrelated", "reader"))).toHaveLength(0);
  tick(30000);
  await sender.tick();
  const restarted = new Desk(d.home, clock);
  try {
    const fresh = new Reviews(restarted);
    const delivery = new Delivery(fresh, C, async (p) => {
      sent.push(p.message + ":" + p.interval);
    });
    tick(30000);
    await delivery.tick();
    expect(sent).toEqual([0, 1, 2].map((i) => request + ":" + i));
    expect(() => fresh.reply(A, uuid(), { request, body: "Seen." })).toThrow("UNAVAILABLE");
    tick(5000);
    const opened = fresh.open(A, uuid(), target.exchange, "Can this target keep minor units?");
    expect(opened.request).toBe(request);
    expect(fresh.channel(B, target.exchange).outreachMs).toBe(65000);
    fresh.reply(B, "seen", { request, body: "Seen." });
    tick(25000);
    expect(await delivery.tick()).toEqual([]);
    expect(fresh.channel(A, target.exchange).exchange.decision).toBeNull();
    const second = fresh.question(A, uuid(), target.exchange, "Which migration date works?");
    expect((await delivery.tick()).map((p) => p.dispatched)).toEqual([true]);
    const counter = fresh.reply(B, uuid(), {
      request: second.request,
      body: "Friday?",
      ask: true,
      disposition: "propose",
    });
    const reverse: string[] = [];
    await fresh.pump(C, async (p) => {
      reverse.push(p.recipient);
    });
    expect(reverse).toEqual(["alice"]);
    fresh.reply(A, uuid(), { request: counter.message, body: "Friday." });
    expect(fresh.settle(A, uuid(), target.exchange, "Friday", "test-A").decision).toBeNull();
    expect(fresh.settle(B, uuid(), target.exchange, "Thursday", "test-B").decision).toBeNull();
    expect(fresh.settle(B, uuid(), target.exchange, "Friday", "test-C").decision).toBe("agreed");
    expect(await delivery.tick()).toEqual([]);
  } finally {
    restarted.close();
  }
  expect(reg.publish(A, "publication", publication("c3", 1))).toEqual(result);
  expect(() => reg.publish(A, "publication", { ...publication("c3", 1), reason: "changed" })).toThrow("KEY_REUSED");
  expect(() => reg.publish(A, "stale", publication("c3", 1))).toThrow("HEAD_MOVED");
});
it("keeps unowned reviews, assignment generations, late replies and broken routes distinct", async () => {
  const { r, A, B, C, token, tick, opening } = setup();
  opening();
  const targets = r.report(A, uuid(), {
    change: "delta",
    family: "price",
    assumptions: ["currency"],
    summary: "Inspect changed assumptions.",
  });
  expect(targets.targets).toHaveLength(1);
  const original = targets.targets[0];
  const noOwner = r.assign(C, uuid(), { task: "invoice", owner: null, modules: ["billing"], channel: null });
  expect(noOwner.transferred[0].route).toBe("unassigned");
  const transfer = r.assign(C, uuid(), {
    task: "invoice",
    owner: "replacement",
    modules: ["billing"],
    channel: "prob:invoice",
  });
  expect(() => r.reply(B, uuid(), { request: original.request!, body: "Late reply." })).toThrow();
  const next = transfer.transferred[0];
  expect(next.generation).toBe(3);
  const failure = await r.pump(C, async () => {
    throw Error("offline");
  });
  expect(failure[0].dispatched).toBe(false);
  const [ok] = await r.pump(C, async () => {});
  expect(ok).toEqual({ pingId: failure[0].pingId, dispatched: true });
  tick(120000);
  expect(await r.pump(C, async () => {})).toEqual([]);
  expect(r.channel(A, next.exchange).messages[0].timedOut).toBe(true);
  const newer = token("replacement", "reader");
  r.reply(newer, uuid(), { request: next.request!, body: "Not used", disposition: "not_applicable" });
  expect(r.channel(A, next.exchange).exchange.decision).toBe("not_applicable");
});
it("resolves transitive pins, loads exact bytes, fences stale checks and disallows incompatible closures", () => {
  const { r, reg, A, B, token, publication, edition, bind, issue, c2, tick } = setup();
  reg.create(A, uuid(), { family: "invoice", suite: "invoice-suite" });
  const i4 = edition("i4", "cents importer", "invoice", ["c2"]);
  reg.publish(A, uuid(), publication("i4", 0, "invoice"));
  const selection = {
    run: "r1",
    stream: "sales",
    task: "invoice",
    source: sha("revision"),
    environment: "local",
    target: "legacy",
    checks: "all",
    policy: "permit",
    root: [{ family: "invoice", serial: 1 }],
  };
  const run = reg.seal(B, "seal", selection);
  expect(run.contractRefs).toEqual(["invoice", "price"]);
  const host = issue(bind("bob", { run: "r1", attempt: 1 }), "executor");
  const load = { run: "r1", attempt: 1, manifest: run.digest, property: "amount" };
  expect(() => reg.attestConsumption(host, uuid(), { ...load, edition: "c2", digest: i4.digest })).toThrow(
    "MIXED_PINS",
  );
  const actual = [
    { edition: "i4", digest: i4.digest },
    { edition: "c2", digest: c2.digest },
  ];
  for (const a of actual) reg.attestConsumption(host, uuid(), { ...load, ...a });
  const verifier = token("check", "verifier");
  const output = {
    run: "r1",
    attempt: 1,
    manifest: run.digest,
    actor: "bob",
    target: "legacy",
    output: "12.50",
    actual,
    suites: ["units", "invoice-suite", "all"],
    governance: true as const,
    coverage: true as const,
    impactsClear: true as const,
    report: "checks-1",
  };
  expect(() => reg.verifyOutput(B, uuid(), output)).toThrow("UNAUTHENTICATED");
  expect(() => reg.verifyOutput(verifier, uuid(), { ...output, actual: [actual[0]] })).toThrow("INCOMPLETE");
  const before = reg.verifyOutput(verifier, "proof", output);
  expect(() => reg.commitAcceptance(verifier, uuid(), before.receipt, "1250")).toThrow("FENCED");
  expect(reg.commitAcceptance(verifier, "accept", before.receipt, "12.50")).toMatchObject({ accepted: before.receipt });
  const active = reg.current("r1", 1);
  const available = reg.publish(A, "new", publication("c3", 1));
  expect(available.targets[0].level).toBe("confirmed");
  expect(reg.current("r1", 1).digest).toBe(active.digest);
  expect(() => reg.commitAcceptance(verifier, uuid(), before.receipt, "12.50")).toThrow();
  expect(reg.commitAcceptance(verifier, "accept", before.receipt, "12.50").accepted).toBe(before.receipt);
  const target = available.targets[0];
  r.reply(B, uuid(), { request: target.request!, body: "Seen." });
  expect(() => reg.verifyOutput(verifier, uuid(), output)).toThrow("REVIEW_REQUIRED");
  r.settle(B, uuid(), target.exchange, "Keep c2", "units");
  r.settle(A, uuid(), target.exchange, "Keep c2", "compat");
  const rechecked = reg.verifyOutput(verifier, "rechecked", output);
  tick(31000);
  expect(() => reg.commitAcceptance(verifier, uuid(), rechecked.receipt, "12.50")).toThrow("FENCED");
  const status = reg.checkReferences(B, uuid(), "invoice");
  expect(status.find((x) => x.family === "price")).toMatchObject({ edition: "c2", available: "c3", reviewed: 2 });
  const next = { ...selection, parent: "r1", run: "r2" };
  expect(() => reg.seal(B, uuid(), { ...next, root: [{ family: "invoice" }, { family: "price" }] })).toThrow(
    "MIXED_PINS",
  );
  edition("i5", "decimal importer", "invoice", ["c3"]);
  reg.publish(A, uuid(), publication("i5", 1, "invoice"));
  expect(() => reg.seal(B, uuid(), next)).toThrow("HEAD_MOVED");
  reg.seal(B, "successor", { ...next, root: [{ family: "invoice", serial: 2 }] });
  expect(reg.adopt(B, "adopt", "r2", 1)).toMatchObject({ attempt: 2, invalidated: ["i4", "c2"] });
  expect(() => reg.current("r1", 1)).toThrow("FENCED");
  expect(() => reg.adopt(B, "late", "r2", 1)).toThrow("FENCED");
  expect(reg.seal(B, "seal", selection)).toEqual(run);
  reg.withdraw(A, uuid(), { ...publication("c3", 2), publication: "unsafe" });
  expect(() => reg.current("r2", 2)).toThrow("UNAVAILABLE");
  expect(() => reg.publish(A, uuid(), { ...publication("c3", 3), publication: "reintroduce" })).toThrow("UNAVAILABLE");
});
it("checks independent source drift and reports only new changes", () => {
  const { r, reg, A, B, C, worktree, opening } = setup();
  opening();
  const path = join(worktree, "approved.txt");
  writeFileSync(path, "minor units");
  reg.track(A, uuid(), "price", "approved.txt");
  writeFileSync(path, "decimal units");
  expect(reg.poll(C, uuid())[0]).toMatchObject({ unpublished: true });
  expect(reg.poll(C, uuid())[0]).not.toHaveProperty("change");
  expect(r.inbox(B)).toHaveLength(1);
});
it("reuses exact advance outreach without treating it as approval of a new publication", () => {
  const { r, reg, A, B, tick, opening, publication } = setup();
  opening();
  const proposed = { ...publication("c3", 1), outreach: "Please check upcoming unit change." };
  const [first] = reg.previewImpact(A, proposed, "advance").targets;
  tick(5000);
  const result = reg.publish(A, "ship", proposed);
  expect(result.targets[0].exchange).toBe(first.exchange);
  expect(r.channel(B, first.exchange).outreachMs).toBe(-5000);
  expect(r.channel(A, first.exchange).messages).toHaveLength(1);
});
it("uses real celld reducer and membership checks for disjoint work, lost post return and both directions", async () => {
  const { r, A, B, d, opening, reg, publication } = setup();
  const cell = createTestCell();
  const command = (operation: string, actorId: string, payload: Record<string, any>, commandId?: string) =>
    cell.accept(buildCommand({ operation, actorId, payload, commandId, context: { teamRunId: "team" } })).result;
  command("create_workspace", "alice", { name: "fixture", description: "demo" });
  command("join_workspace", "bob", {});
  command("create_problem", "alice", { title: "invoice", description: "demo" }, "invoice");
  command("claim_problem", "bob", { problemId: "prob:invoice" });
  command("declare_work_intent", "bob", {
    problemId: "prob:invoice",
    readScopes: ["src/invoices"],
    contractRefs: ["price"],
    leaseUntil: "2099-01-01T00:00:00.000Z",
  });
  let lost = true;
  const hub: Hub = async (method, args) => {
    const op = method.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    const { command: metadata, agentId, workspaceId, ...payload } = args as any;
    let result;
    if (metadata) {
      result = command(op, agentId, payload, metadata.id);
      if (method === "postMessage" && lost) {
        lost = false;
        throw Error("lost acknowledgment");
      }
    } else {
      const page = query(cell.state(), op, agentId, payload);
      if (!page.ok) throw Error(page.rejection.message);
      result = page.result;
    }
    return { ...result, coordination: { backend: "celld" } };
  };
  const bridge = new HubBridge(d, hub, { workspaceId: "ws-1", teamRunId: "team" });
  opening();
  const publicationResult = reg.publish(A, "release", { ...publication("c3", 1), outreach: "Can you verify units?" });
  const target = publicationResult.targets[0];
  const change = await bridge.report(A, publicationResult.change);
  expect(change.matches[0]).toMatchObject({ targetAgentId: "bob", targetProblemId: "prob:invoice" });
  await expect(bridge.flush(A, target.exchange)).rejects.toThrow("lost acknowledgment");
  expect(await bridge.flush(A, target.exchange)).toHaveLength(1);
  expect(await bridge.read(B, target.exchange)).toHaveLength(1);
  r.reply(B, "reply", { request: target.request!, body: "Seen." });
  await bridge.flush(B, target.exchange);
  expect(await bridge.read(A, target.exchange)).toHaveLength(2);
  expect(cell.state()!.channels["prob:invoice"].map((m) => m.agentId)).toEqual(["alice", "bob"]);
  expect(cell.state()!.impacts[change.matches[0].impactId].status).toBe("pending");
});
