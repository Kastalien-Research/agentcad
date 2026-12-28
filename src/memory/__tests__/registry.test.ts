import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { initAuthority, issue, openAuthority, revoke } from "../authority.js";
import { execute } from "../broker.js";
import { hash, schema } from "../kernel.js";
import { relay } from "../hub.js";
import { reduce } from "../../celld/domain/reducer.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function setup(hub?: string) {
  const root = mkdtempSync(join(tmpdir(), "uc-registry-"));
  dirs.push(root);
  const home = join(root, "authority"),
    tree = join(root, "project");
  mkdirSync(tree);
  const now = Date.now();
  let clock = now;
  initAuthority(home, tree, {
    enabled: ["coordination"],
    quotaBytes: 1024,
    retentionMs: 1000,
    intervalMs: 30000,
    windowMs: 120000,
  });
  const role = (actor: string, roles: string[]) =>
    issue(
      home,
      {
        actor,
        roles,
        host: "cooperator",
        nativeSession: actor,
        sourceEpoch: "test",
        snapshot: "fixture",
        environment: "pilot",
        toolVersion: "test",
        validator: "check",
        tree,
        destination: "operator",
        audiences: ["owner"],
        publisherFamilies: ["price", "invoice", "tax", "service"],
        controls: ["total", "draft"],
        ...(hub ? { workspace: "fixture", hubAgent: actor } : {}),
        expires: now + 86400000,
      },
      clock,
    );
  const a = role("A", ["manage", "coordinate", "publish"]);
  const b = role("B", ["coordinate", "execute", "deliver"]);
  const c = role("C", ["coordinate", "execute"]);
  const v = role("V", ["verify"]);
  function actor(token: string) {
    return (op: string, params: object = {}, requestId: string = randomUUID()) =>
      execute(home, token, { schema, op, requestId, params }, () => clock).items[0] as any;
  }
  const A = actor(a.token),
    B = actor(b.token),
    C = actor(c.token),
    V = actor(v.token);
  function stage(family: string, value: string, deps: string[] = []) {
    return A("stageEdition", {
      family,
      base64: Buffer.from(value).toString("base64"),
      dependencies: deps,
      suite: "check",
      media: "text/plain",
    }).edition;
  }
  const c2 = stage("price", "cents");
  A("publish", { edition: c2, expected: 0, reason: "initial" });
  const assign = (owner: string, expected: number) =>
    A("assign", { task: "billing", owner, expected, lease: now + 3600000, modules: ["invoice"], problemId: hub });
  assign("B", 0);
  function publish(params: object = {}) {
    const c3 = stage("price", "decimal");
    return { c3, ...A("publish", { edition: c3, expected: 1, reason: "amount changed to decimal", ...params }) };
  }
  const reference = (basis = "opened") =>
    B("reference", { task: "billing", family: "price", property: "amount", basis, edition: c2 });
  function adopt(roots: object[], parent?: string, expected = 0) {
    const m = B("seal", { roots, task: "billing", parent });
    const { generation, recheck } = B("adopt", { run: m.run, expected });
    for (const pin of m.body.pins)
      B("attestConsumption", {
        run: m.run,
        generation,
        edition: pin.edition,
        manifest: m.digest,
        observed: pin.sha,
      });
    return { ...m, generation, recheck };
  }
  return {
    A,
    B,
    C,
    V,
    a,
    b,
    c,
    v,
    assign,
    home,
    tree,
    now,
    stage,
    publish,
    reference,
    c2,
    adopt,
    advance: (ms: number) => (clock += ms),
  };
}

describe("two way coordination without optional memory", () => {
  it("publishes before a reply, emits a possible notice, deduplicates, stops at receipt and keeps review open", () => {
    const f = setup();
    f.reference();
    f.reference("possible");
    expect(() => f.B("sessions")).toThrow("UNSUPPORTED");
    const p = f.publish();
    expect(p.stakeholders).toHaveLength(1);
    const item = p.stakeholders[0];
    expect(item).toMatchObject({ owner: "B", possible: true, route: "local" });
    const exchange = item.exchange;
    const notice = f.B("pings")[0];
    expect(notice).toMatchObject({ author: "workspace", slot: 0 });
    expect(notice.text).toContain("Possible");
    expect(f.B("pings")).toEqual([]);
    expect(f.C("inbox")).toEqual([]);
    expect(() => f.C("channel", { exchange })).toThrow("UNAVAILABLE");
    f.B("received", { ping: notice.id });
    f.advance(30000);
    expect(f.B("pings")[0].slot).toBe(1);
    f.advance(30000);
    expect(f.B("pings")[0].slot).toBe(2);
    f.advance(5000);
    const reply = { exchange, reply: notice.message, message: "Seen" };
    expect(() => f.A("reply", reply)).toThrow("UNAVAILABLE");
    const receipt = f.B("reply", reply, "seen");
    expect(f.B("reply", reply, "seen")).toEqual(receipt);
    expect(() => f.B("reply", { ...reply, message: "Changed" }, "seen")).toThrow("KEY_REUSED");
    f.advance(25000);
    expect(f.B("pings")).toEqual([]);
    expect(f.A("pings")).toEqual([]);
    const channel = f.A("channel", { exchange });
    expect(channel.messages[0].ack).toBe(receipt.message);
    expect(channel.contactMs).toBeNull();
    expect(channel.review).toBeNull();
    const checked = f.B("checkReferences", { task: "billing" });
    expect(checked[0].changes[0].exchange).toBe(exchange);
    expect(f.B("checkReferences", { task: "billing" })[0].changes).toEqual([]);
    expect(f.B("inbox")).toHaveLength(1);
  });
  it("allows late contact, reverse questions and independent review after a timeout", () => {
    const f = setup();
    f.reference();
    const p = f.publish();
    const { exchange } = p.stakeholders[0];
    const notice = f.B("pings")[0];
    f.advance(80000);
    expect(f.B("pings").map((x: any) => x.slot)).toEqual([2]);
    f.A("reply", { exchange, message: "Please check the migration", question: true });
    expect(f.B("pings")).toEqual([]);
    expect(f.A("channel", { exchange }).contactMs).toBe(80000);
    f.advance(60000);
    expect(f.B("pings")).toEqual([]);
    expect(f.B("channel", { exchange }).messages[0].overdue).toBe(true);
    const question = f.B("reply", {
      exchange,
      reply: notice.message,
      message: "Can we stay on c2?",
      question: true,
    });
    expect(f.A("pings")[0].message).toBe(question.message);
    f.A("reply", { exchange, reply: question.message, message: "Yes, for the old release." });
    f.B("reply", { exchange, message: "Using the old release.", disposition: "not_applicable" });
    expect(f.A("channel", { exchange }).review).toBe("not_applicable");
    expect(f.A("pings")).toEqual([]);
  });
  it("refuses stale assignments, transfers pending obligations and reaches the current owner", () => {
    const f = setup();
    f.reference("retained");
    const p = f.publish({ contact: "Migrate now?" });
    const m = f.B("pings")[0];
    expect(m.author).toBe("A");
    f.assign("C", 1);
    expect(() => f.B("reply", { exchange: m.exchange, reply: m.message, message: "seen" })).toThrow("FENCED");
    expect(f.B("inbox")).toEqual([]);
    const current = f.C("pings")[0];
    expect(current.exchange).not.toBe(p.stakeholders[0].exchange);
    expect(f.C("channel", { exchange: current.exchange }).generation).toBe(2);
    expect(() => f.C("reply", { exchange: current.exchange, reply: m.message, message: "old id" })).toThrow(
      "UNAVAILABLE",
    );
  });
  it("finds a missed source change through the registry after a checkpoint rollback and keeps draft drift separate", () => {
    const f = setup();
    f.reference();
    const p = f.publish();
    // Fault injection. The underlying publication survives a missing exchange.
    const db = openAuthority(f.home);
    db.exec("DELETE FROM pings; DELETE FROM messages; DELETE FROM exchanges;");
    db.close();
    const review = f.B("checkReferences", { task: "billing" })[0];
    expect(review.changes[0].change).toBe(p.publication);
    expect(f.B("pings")).toHaveLength(1);
    writeFileSync(join(f.tree, "draft"), "unreported");
    expect(f.B("observeSource", { task: "billing", family: "price", path: "draft" }).drift).toBe(true);
    expect(f.B("inspect", { edition: p.c3 }).sha).toBe(hash("decimal"));
  });
});

describe("registry", () => {
  it("rejects mixed pins, unknown dependencies, stale seals and late attempts without rewriting a manifest", () => {
    const f = setup();
    const i4 = f.stage("invoice", "legacy", [f.c2]);
    f.A("publish", { edition: i4, expected: 0, reason: "legacy" });
    const old = f.adopt([{ family: "invoice", expected: 1 }]);
    expect(old.body.pins.map((x: any) => x.edition)).toEqual([i4, f.c2]);
    const { c3 } = f.publish();
    expect(f.B("manifest", { run: old.run }).digest).toBe(old.digest);
    expect(() => f.B("seal", { task: "billing", roots: [{ family: "price", expected: 1 }] })).toThrow(
      "HEAD_MOVED",
    );
    expect(() => f.B("resolve", { task: "billing", roots: [{ family: "invoice" }, { family: "price" }] })).toThrow(
      "MIXED_PINS",
    );
    expect(() => f.stage("invoice", "bad", ["missing"])).toThrow("UNAVAILABLE");
    const i5 = f.stage("invoice", "new", [c3]);
    f.A("publish", { edition: i5, expected: 1, reason: "updated" });
    const next = f.adopt([{ family: "invoice", expected: 2 }], old.run, 1);
    expect(next.recheck.sort()).toEqual(["invoice", "price"]);
    expect(() => f.B("adopt", { run: next.run, expected: 1 })).toThrow("FENCED");
    expect(() =>
      f.B("attestConsumption", {
        run: old.run,
        generation: 1,
        edition: f.c2,
        observed: hash("cents"),
        manifest: old.digest,
      }),
    ).toThrow("FENCED");
    expect(() =>
      f.B("attestConsumption", {
        run: next.run,
        generation: 2,
        edition: f.c2,
        observed: hash("cents"),
        manifest: next.digest,
      }),
    ).toThrow("MIXED_PINS");
  });
  it("fences stale proof, modified files, missing verification and withdrawal independently of Seen", () => {
    const f = setup();
    const old = f.adopt([{ family: "price", expected: 1 }]);
    const output = join(f.tree, "total");
    writeFileSync(output, "12.50");
    const params = {
      run: old.run,
      generation: 1,
      output: "total",
      expected: hash("12.50"),
      suites: ["check"],
      governance: true,
      impactsClear: true,
      target: "legacy",
    };
    const verify = () => f.V("verifyOutput", params).proof;
    const proof = verify();
    const p = f.publish();
    expect(() => f.V("commitAcceptance", { proof })).toThrow("FENCED");
    const ping = f.B("pings")[0];
    f.B("reply", { exchange: ping.exchange, reply: ping.message, message: "seen" });
    expect(verify).toThrow("INCOMPLETE");
    f.B("reply", {
      exchange: ping.exchange,
      message: "Legacy target still supported",
      disposition: "not_applicable",
    });
    const second = verify();
    writeFileSync(output, "wrong");
    expect(() => f.V("commitAcceptance", { proof: second })).toThrow("FENCED");
    writeFileSync(output, "12.50");
    const third = verify();
    expect(f.V("commitAcceptance", { proof: third }).contractEvidence.digest).toBe(old.digest);
    f.A("withdrawEdition", { edition: f.c2, expected: 2, reason: "removed" });
    expect(verify).toThrow("UNAVAILABLE");
    expect(f.B("manifest", { run: old.run }).digest).toBe(old.digest);
    expect(f.B("inspect", { edition: f.c2 }).withdrawn).toBe(true);
    expect(f.B("inspect", { edition: p.c3 }).withdrawn).toBe(false);
  });
  it("rejects after expiration and denies impersonation", () => {
    const f = setup();
    expect(() => f.B("publish", { edition: f.c2, expected: 1, reason: "mine" })).toThrow("UNSUPPORTED");
    revoke(f.home, f.a.key);
    expect(() => f.A("inbox")).toThrow("UNAUTHENTICATED");
    f.advance(4000000);
    expect(() => f.reference()).toThrow("FENCED");
  });
});

it("routes an actual celld impact and both channel directions and recovers an ambiguous post", async () => {
  let state: any = null,
    revision = 0;
  function apply(operation: string, actorId: string, payload: any, commandId: string = randomUUID()) {
    const result = reduce(
      state,
      {
        operation,
        actorId,
        commandId,
        workspaceId: "fixture",
        payload,
        issuedAt: new Date().toISOString(),
        context: { teamRunId: "fixture" },
      } as any,
      revision,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.rejection.code);
    state = result.state;
    revision++;
    return result.result as any;
  }
  apply("create_workspace", "A", { name: "open", description: "fixture" });
  apply("join_workspace", "B", {});
  const problemId = apply("create_problem", "B", { title: "billing", description: "disjoint" }).problem.id;
  apply("claim_problem", "B", { problemId });
  const f = setup(problemId);
  let lose = true;
  async function hub(op: string, args: any) {
    switch (op) {
      case "listProblems":
        return { problems: Object.values(state.problems) };
      case "readChannel":
        return { messages: state.channels[args.problemId] ?? [] };
      case "listImpacts":
        return { impacts: Object.values(state.impacts) };
    }
    const wire = op.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    const result = apply(wire, args.agentId, args, args.command.id);
    if (wire === "post_message" && lose) {
      lose = false;
      throw new Error("disconnect");
    }
    return result;
  }
  // Deliver the baseline publication before the consumer starts its intent.
  await relay(f.home, f.a.token, hub);
  f.reference();
  await relay(f.home, f.b.token, hub);
  f.publish({ contact: "Can you check units?" });
  await expect(relay(f.home, f.a.token, hub)).rejects.toThrow("disconnect");
  await relay(f.home, f.a.token, hub);
  expect(Object.keys(state.impacts)).toHaveLength(1);
  const m = f.B("pings")[0];
  f.B("reply", { exchange: m.exchange, reply: m.message, message: "Seen" });
  await relay(f.home, f.b.token, hub);
  expect(state.channels[problemId].map((m: any) => m.agentId)).toEqual(["A", "B"]);
  expect((Object.values(state.impacts)[0] as any).status).toBe("pending");
  const messages = f.A("channel", { exchange: m.exchange }).messages;
  expect(messages.map((m: any) => m.relay)).toEqual(state.channels[problemId].map((m: any) => m.id));
});
