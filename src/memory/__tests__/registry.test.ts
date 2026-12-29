import { expect, it, onTestFinished, vi } from "vitest";
import { configure, hash, transact, uid } from "../authority.js";
import { channel, dispatch, pendingNotices } from "../channel.js";
import { world } from "./fixture.js";
import { importJournal, mirror } from "../hub.js";
import { createTestCell, buildCommand } from "../../celld/__tests__/helpers.js";
import { query } from "../../celld/domain/queries.js";
import { writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { sample } from "../sample.js";

function actors() {
  const w = world({ intervalMs: 30000, windowMs: 120000 });
  const a = w.grant("pricing", ["coordinate", "publisher", "hub", "watch"], {
    session: "producer",
    hubAgent: "id-A",
    hubWorkspace: "ws-test",
  }).file;
  const b = w.grant("billing", ["coordinate", "runner", "hub", "watch"], {
    task: "invoices",
    session: "recipient",
    hubAgent: "id-B",
    hubWorkspace: "ws-test",
  }).file;
  const c = w.grant("reviewer", ["coordinate", "verifier", "watch"]).file;
  const problem = { task: "invoices", generation: 1 };
  w.assign("invoices", "billing");
  w.assign("untouched", "reviewer", 0, ["other"]);
  const stage = (family: string, content: string, dependencies: string[] = [], assumptions: string[] = []) =>
    w.reg(a, "stageEdition", {
      family,
      content,
      dependencies,
      assumptions,
      suite: "units",
      description: content,
      senderModules: ["pricing"],
    }).edition;
  const publish = (edition: string, expected: number, extra = {}, change = uid()) =>
    w.reg(a, "publish", { edition, expected, change, reason: "Review the units.", ...extra });
  const poll = (file: string, mode: "dispatched" | "failed" = "dispatched") =>
    transact(file, "watch", (ctx) => dispatch(ctx, () => mode), w.clock);
  const ref = (edition: string, relation = "required") =>
    w.reg(b, "xref", { task: "invoices", family: "units", edition, property: "denomination", relation });
  const c2 = stage("units", "cents");
  publish(c2, 0);
  const c3 = stage("units", "decimals");
  return { ...w, a, b, c, c2, c3, problem, stage, publish, poll, ref };
}

it("publishes before contact with history disabled, routes possible use, and separates producer timing from receipt", () => {
  const w = actors();
  w.ref(w.c2, "opened");
  w.ref(w.c2, "opened");
  const p = w.publish(w.c3, 1);
  expect(p.stakeholders).toHaveLength(1);
  const [x] = p.stakeholders;
  expect(x).toMatchObject({
    owner: "billing",
    possible: true,
    route: "channel",
    delayMs: null,
    next: "contact",
  });
  expect(w.thread(w.c)).toEqual([]);
  expect(w.thread(w.b)[0]).toMatchObject({
    sender: "workspace",
    recipient: "billing",
    task: "invoices",
    status: "pending",
  });
  expect(w.thread(w.a)[0].body).toContain("Possible dependency");
  expect(w.poll(w.b).map((p) => p.slot)).toEqual([0]);
  w.advance(30000);
  expect(w.poll(w.b).map((p) => p.slot)).toEqual([1]);
  expect(w.poll(w.b)).toEqual([]);
  w.advance(30000);
  expect(w.poll(w.b).map((p) => p.slot)).toEqual([2]);
  w.advance(5000);
  const receipt = { ...w.problem, parent: x.opening, disposition: "seen", body: "Seen", request: false };
  expect(() => w.post(w.a, receipt)).toThrow("UNAVAILABLE");
  const ack = w.post(w.b, receipt, "seen");
  expect(w.post(w.b, receipt, "seen")).toEqual(ack);
  expect(() => w.post(w.b, { ...receipt, body: "conflict" }, "seen")).toThrow("KEY_REUSED");
  expect(w.thread(w.a).find((m) => m.message === x.opening).answer).toBe(ack.message);
  w.advance(25000);
  expect(w.poll(w.b)).toEqual([]);
  expect(w.poll(w.a)).toHaveLength(1);
  w.advance(30000);
  expect(w.poll(w.a)).toEqual([]);
  expect(w.reg(w.b, "checkReferences", { task: "invoices" }).reviewed).toBe(1);
  expect(w.reg(w.a, "contact", { exchange: x.id, body: "Do we need to migrate?" }).delayMs).toBe(120000);
  expect(w.thread(w.b).filter((m) => m.sender === "pricing")).toHaveLength(1);
  expect(w.reg(w.a, "status", { task: "invoices" }).exchanges[0].assessment).toBeUndefined();
});

it("survives unavailable dispatch, downtime, timeout, return questions and reassignment", () => {
  const w = actors();
  const request = w.post(w.a, { ...w.problem, body: "Opened?", request: true });
  const first = w.poll(w.b, "failed");
  expect(first[0].status).toBe("failed");
  w.advance(5001);
  expect(w.poll(w.b)[0].ping).toBe(first[0].ping);
  w.advance(85000);
  expect(w.poll(w.b).map((p) => p.slot)).toEqual([3]);
  const reply = w.post(w.b, {
    ...w.problem,
    body: "Can we defer?",
    parent: request.message,
    request: true,
    disposition: "dispute",
  });
  expect(w.poll(w.a)[0].item.message).toBe(reply.message);
  w.advance(125000);
  expect(w.poll(w.a)).toEqual([]);
  expect(w.thread(w.a).at(-1).status).toBe("unacknowledged");
  w.post(w.a, { ...w.problem, body: "Yes", parent: reply.message, request: false });
  const fresh = w.post(w.a, { ...w.problem, body: "Second question", request: true });
  w.assign("invoices", "reviewer", 1);
  expect(() => w.post(w.b, { ...w.problem, body: "Seen", parent: fresh.message, request: false })).toThrow(
    "FENCED",
  );
  expect(w.thread(w.c).some((m) => m.generation === 2 && m.parent === fresh.message)).toBe(true);
  expect(w.poll(w.b)).toEqual([]);
  expect(w.poll(w.c)).toHaveLength(1);
});

it("ends the expired subscription but keeps live unanswered requests and transfers the old obligation", () => {
  const w = actors();
  const now = vi.spyOn(Date, "now").mockImplementation(w.clock);
  onTestFinished(() => now.mockRestore());
  const project = transact(w.admin, "owner", (ctx) => ctx.project);
  const successor = w.grant("next", ["coordinate", "watch"], { session: "new-owner" }).file;
  const notices = (file = w.b, session_id = "recipient") =>
    pendingNotices(file, project, { session_id }, ["billing"]);
  const short = {
    task: "legacy",
    owner: "billing",
    modules: ["billing"],
    expected: 0,
    expires: w.clock() + 500,
  };
  channel(w.admin, "assign", short, uid(), w.clock);
  w.assign("different-module", "billing", 0, ["shipping"]);
  const ask = (task: string) => w.post(w.a, { task, generation: 1, request: true, body: "Check " + task });
  const old = ask(short.task);
  const live = ask(w.problem.task);
  ask("different-module");
  expect(notices().map((m) => m.request)).toEqual([old.message, live.message]);

  w.advance(500);
  expect(notices().map((m) => m.request)).toEqual([live.message]);
  expect(w.poll(w.b).map((p) => p.item.task)).toEqual(["invoices", "different-module"]);
  expect(() => ask(short.task)).toThrow("ROUTE_UNAVAILABLE");
  w.advance(120000);
  expect(w.poll(w.b)).toEqual([]);
  expect(w.thread(w.b).find((m) => m.message === live.message).status).toBe("unacknowledged");
  expect(notices().map((m) => m.request)).toEqual([live.message]);
  w.post(w.b, { ...w.problem, parent: live.message, request: false, disposition: "seen", body: "Seen" });
  expect(notices()).toEqual([]);

  w.assign(short.task, "next", 1);
  const [transfer] = w.thread(successor);
  expect(transfer).toMatchObject({ parent: old.message, recipient: "next", generation: 2 });
  const history = transact(w.admin, "owner", ({ db }) =>
    db.prepare("SELECT sender, body, retired, answer FROM messages WHERE message=?").get(old.message),
  );
  expect(history).toMatchObject({ sender: "pricing", body: "Check legacy", retired: 1, answer: null });
  expect(notices(successor, "new-owner").map((m) => m.request)).toEqual([transfer.message]);
  expect(w.poll(successor).map((p) => p.slot)).toEqual([0]);
  expect(notices()).toEqual([]);
});

it("fails closed on missing or inconsistent routes only for the affected scope", () => {
  const w = actors();
  const project = transact(w.admin, "owner", (ctx) => ctx.project);
  w.post(w.a, { ...w.problem, body: "Verify the importer", request: true });
  const pending = (module: string) => pendingNotices(w.b, project, { session_id: "recipient" }, [module]);
  // Simulate damaged authority state that a normal reassignment would retire.
  transact(w.admin, "owner", ({ db }) => {
    db.prepare("UPDATE roles SET generation=generation+1 WHERE task=?").run(w.problem.task);
  });
  expect(pending("shipping")).toEqual([]);
  expect(() => pending("billing")).toThrow("FENCED");
  transact(w.admin, "owner", ({ db }) => {
    db.prepare("DELETE FROM roles WHERE task=?").run(w.problem.task);
  });
  expect(pending("shipping")).toEqual([]);
  expect(() => pending("billing")).toThrow("ROUTE_UNAVAILABLE");
});

it("reuses advance outreach, discovers assumption-only stakeholders and checks every intervening source control", () => {
  const w = actors();
  w.reg(w.b, "xref", {
    task: "invoices",
    relation: "assumption",
    family: "decimal-precision",
    property: "two digits",
  });
  const future = w.stage("tax", "precision changed", [], ["decimal-precision"]);
  const proposal = {
    change: "new-scale",
    expected: 0,
    edition: future,
    reason: "Review the units.",
    contact: "Before we ship",
  };
  expect(w.reg(w.a, "advance", proposal)).toHaveLength(1);
  w.advance(125);
  const actual = w.publish(future, 0, {}, proposal.change);
  expect(actual.stakeholders[0].delayMs).toBe(-125);
  expect(w.thread(w.b)).toHaveLength(1);
  const drift = {
    edition: future,
    reason: "File contents changed",
    source: "path1",
    observed: hash("other"),
  };
  w.reg(w.b, "observeSource", drift);
  expect(w.reg(w.b, "observeSource", drift).changed).toBe(false);
  w.reg(w.b, "observeSource", { ...drift, observed: hash("precision changed") });
  w.reg(w.a, "withdraw", { edition: future, reason: "Wrong precision" });
  const review = w.reg(w.b, "checkReferences", { task: "invoices" });
  expect(review.items.map((v: any) => v.change.kind)).toEqual([
    "publication",
    "drift",
    "drift",
    "withdrawal",
  ]);
  expect(review.checked).toBe(5);
  expect(w.thread(w.b).filter((m) => m.recipient === "billing")).toHaveLength(4);
  expect(w.thread(w.b).filter((m) => m.recipient === "pricing")).toHaveLength(2);
  expect(w.reg(w.b, "checkReferences", { task: "invoices" }).items).toHaveLength(4);
  expect(w.thread(w.b).filter((m) => m.recipient === "billing")).toHaveLength(4);
  expect(w.thread(w.b).filter((m) => m.recipient === "pricing")).toHaveLength(2);
  const later = review.items[1].exchange;
  w.reg(w.b, "review", { exchange: later.id, generation: 1, reason: "No effect on the pinned target" });
  expect(w.reg(w.b, "checkReferences", { task: "invoices" }).reviewed).toBe(1);
  w.reg(w.b, "review", { exchange: review.items[0].exchange.id, generation: 1, reason: "Reviewed" });
  expect(w.reg(w.b, "checkReferences", { task: "invoices" }).reviewed).toBe(3);
});

it("seals exact transitive pins, fences superseded attempts and keeps current withdrawal independent of verification", () => {
  const w = actors();
  const i4 = w.stage("import", "version 4", [w.c2]);
  w.publish(i4, 0);
  const plan = {
    task: "invoices",
    source: "snapshot1",
    environment: "test",
    checks: "invoice-suite",
    roots: [{ family: "import", expected: 1 }],
  };
  const run = w.reg(w.b, "seal", plan, "seal");
  expect(w.reg(w.b, "seal", plan, "seal")).toEqual(run);
  expect(run.pins.map((p: any) => p.edition).sort()).toEqual([w.c2, i4].sort());
  const active = w.reg(w.b, "adopt", { run: run.run, expected: 0 });
  expect(active.attempt).toBe(1);
  const gate = { task: plan.task, run: run.run, attempt: active.attempt, manifest: run.digest };
  const verify = {
    ...gate,
    output: "12.50",
    target: "still-supported",
    checks: "invoice-suite",
    verified: true,
    observed: [i4, w.c2],
    approvedEditions: [i4, w.c2],
    decisionsCurrent: true,
    impactsClear: true,
  };
  expect(() => w.reg(w.c, "verifyOutput", verify)).toThrow("INCOMPLETE");
  expect(() => w.reg(w.b, "attestConsumption", { ...gate, edition: w.c2, content: "decimals" })).toThrow(
    "MIXED_PINS",
  );
  for (const [edition, content] of [
    [i4, "version 4"],
    [w.c2, "cents"],
  ])
    w.reg(w.b, "attestConsumption", { ...gate, edition, content });
  expect(w.reg(w.b, "checkReferences", { task: plan.task }).available.every((p: any) => p.loaded)).toBe(true);
  const proof = w.reg(w.c, "verifyOutput", verify);
  const commit = {
    ...gate,
    output: "12.50",
    target: verify.target,
    proof: proof.id,
    decisionsCurrent: true,
    impactsClear: true,
  };
  w.publish(w.c3, 1);
  expect(w.reg(w.b, "status", { task: plan.task }).active.run).toBe(run.run);
  expect(() => w.reg(w.c, "commitAcceptance", commit)).toThrow("FENCED");
  const newProof = w.reg(w.c, "verifyOutput", verify);
  expect(w.reg(w.c, "commitAcceptance", { ...commit, proof: newProof.id }).contractEvidence.output).toBe(
    hash("12.50"),
  );
  expect(() =>
    w.reg(w.b, "seal", { ...plan, roots: [...plan.roots, { family: "units", edition: w.c3 }] }),
  ).toThrow("MIXED_PINS");
  expect(() => w.reg(w.b, "resolve", { ...plan, roots: [{ family: "units", expected: 1 }] })).toThrow(
    "HEAD_MOVED",
  );
  const i5 = w.stage("import", "version 5", [w.c3]);
  w.publish(i5, 1);
  expect(w.reg(w.b, "compare", { before: i4, after: i5 }).dependencies).toEqual({
    added: [w.c3],
    removed: [w.c2],
  });
  const successor = w.reg(w.b, "seal", {
    ...plan,
    parent: run.run,
    roots: [{ family: "import", expected: 2 }],
  });
  w.reg(w.b, "adopt", { run: successor.run, expected: 1 });
  expect(() => w.reg(w.c, "verifyOutput", verify)).toThrow("FENCED");
  expect(() => w.reg(w.b, "adopt", { run: successor.run, expected: 1 })).toThrow("FENCED");
  w.reg(w.a, "withdraw", { edition: w.c3, reason: "Quarantined" });
  expect(() =>
    w.reg(w.b, "attestConsumption", {
      ...gate,
      run: successor.run,
      attempt: 2,
      manifest: successor.digest,
      edition: w.c3,
      content: "decimals",
    }),
  ).toThrow("WITHDRAWN");
  expect(w.reg(w.b, "seal", plan, "seal")).toEqual(run);
});

it("observes file drift and restoration independently from Hub activity without republishing", () => {
  const w = actors();
  w.ref(w.c2, "opened");
  const file = join(w.root, "currency.txt");
  writeFileSync(file, "cents");
  const check = () => sample(w.b, "currency", w.c2, uid()) as any;
  expect(check).toThrow("UNAUTHORIZED");
  configure(w.admin, { trackedSources: { currency: { family: "units", path: "currency.txt" } } });
  expect(check().changed).toBe(false);
  writeFileSync(file, "decimals");
  const result = check();
  expect(result.change).toMatchObject({
    issuer: "pricing",
    observer: "billing",
    kind: "drift",
    edition: w.c2,
  });
  expect(w.poll(w.b)).toHaveLength(1);
  expect(w.poll(w.a)[0].item.body).toContain("Contact the consumer");
  expect(check().changed).toBe(false);
  writeFileSync(file, "cents");
  expect(check().change.kind).toBe("drift");
  const status = w.reg(w.b, "checkReferences", { task: "invoices" });
  expect(status.items.map((v: any) => v.available)).toEqual([w.c2, w.c2]);
  expect(w.thread(w.b).filter((m) => m.request)).toHaveLength(2);
  symlinkSync(file, join(w.root, "alias.txt"));
  configure(w.admin, { trackedSources: { currency: { family: "units", path: "alias.txt" } } });
  expect(check).toThrow("UNAVAILABLE");
});

it("separates Hub post readback from delivery and fences stale journal importers by source sequence", async () => {
  const w = actors();
  const local = w.post(w.a, { ...w.problem, body: "review", request: true });
  const messages: any[] = [];
  const hub = async (method: string, p: any) => {
    if (method === "readChannel") return { problemId: p.problemId, messages };
    expect(method).toBe("postMessage");
    const message = { agentId: p.agentId, id: "msg:" + p.command.id, content: p.content };
    messages.push(message);
    throw Error("ambiguous transport failure");
  };
  await expect(mirror(w.a, local.message, hub)).rejects.toThrow("ambiguous");
  expect(await mirror(w.a, local.message, hub)).toMatchObject({ status: "stored" });
  expect(messages).toHaveLength(1);
  expect(w.thread(w.a)[0].status).toBe("pending");
  await expect(mirror(w.b, local.message, hub)).rejects.toThrow("UNAVAILABLE");
  configure(w.admin, { imports: true });
  const importer = w.grant("witness", ["read", "hub", "import"], {
    hubAgent: "I",
    hubWorkspace: "ws-test",
  }).file;
  const event = (n: number) => ({
    eventId: "entry" + n,
    sequence: n,
    type: "message_posted",
    data: { problemId: "invoices", body: "excluded" },
  });
  const feed =
    (...events: any[]) =>
    async () => ({ events });
  const opts = { epoch: "initial", start: 58, head: 60, tasks: ["invoices"] };
  await expect(importJournal(importer, opts, feed(event(60)))).rejects.toThrow("RESYNC");
  expect(w.items(importer, "sessions")).toHaveLength(0);
  expect((await importJournal(importer, opts, feed(event(59), event(60)))).cursor).toBe(60);
  expect((await importJournal(importer, opts, feed(event(59), event(60)))).cursor).toBe(60);
  expect(w.items(importer, "select")).toHaveLength(2);
  expect(JSON.stringify(w.items(importer, "select"))).not.toContain("excluded");
  await expect(
    importJournal(importer, opts, feed({ ...event(59), type: "impact_detected" })),
  ).rejects.toThrow("RESYNC");
  await expect(
    importJournal(importer, opts, async () => {
      await importJournal(importer, opts, feed());
      return { events: [] };
    }),
  ).rejects.toThrow("FENCED");
});

it("records and reads both directions using the actual celld reducer and membership-checked channel query", async () => {
  const cell = createTestCell();
  const send = (actorId: string, operation: string, payload: any, commandId?: string) =>
    cell.accept(buildCommand({ operation, actorId, payload, commandId })).result;
  send("A", "create_workspace", { name: "test", description: "two owners" });
  send("B", "join_workspace", {});
  const created = send("B", "create_problem", { title: "invoices", description: "use units" }, "review");
  const task = (created.problem as any).id;
  send("B", "claim_problem", { problemId: task });
  const w = world();
  const credential = (actor: string) =>
    w.grant(actor, ["coordinate", "hub"], { hubAgent: actor, hubWorkspace: "ws-1" }).file;
  const a = credential("A"),
    b = credential("B");
  w.assign(task, "B");
  const hub = async (method: string, p: any) => {
    if (method === "postMessage")
      return send(p.agentId, "post_message", { problemId: p.problemId, content: p.content }, p.command.id);
    const response = query(cell.state(), "read_channel", p.agentId, { problemId: p.problemId });
    if (!response.ok) throw Error("not a member");
    return response.result;
  };
  const msg = w.post(a, { task, generation: 1, body: "Can you check?", request: true });
  const posted = await mirror(a, msg.message, hub);
  await mirror(a, msg.message, hub);
  const ack = w.post(b, {
    task,
    generation: 1,
    parent: msg.message,
    body: "Seen",
    disposition: "seen",
    request: false,
  });
  await mirror(b, ack.message, hub);
  const saved = cell.state()!.channels[task];
  expect(saved.map((m) => m.agentId)).toEqual(["A", "B"]);
  expect(saved[0].id).toBe(posted.hubId);
  expect(saved[1].content).toContain(msg.message);
  expect(Object.values(cell.state()!.impacts)).toHaveLength(0);
});
