import assert from "node:assert/strict";
import { writeFileSync, readdirSync, renameSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./memory-fixture.mjs";
import { hash } from "../memory/primitives.mjs";
import { deliverQueue, readImpact, receiveImpact } from "../memory/bridge.mjs";
import { pollSources } from "../memory/broker.mjs";
import { revoke } from "../memory/authority.mjs";

const policy = { features: ["coordination"], pollMs: 1000 };
const access = ["coordinate", "assign", "publish"];
function team(t, options = {}) {
  const f = fixture(t, { policy });
  const producer = f.client({
    actor: "producer",
    session: "p",
    permissions: access,
    families: ["currency", "invoice"],
    trackedPaths: ["input"],
    ...options,
  });
  const owner = f.client({ actor: "consumer", session: "b", permissions: ["coordinate"] });
  const other = f.client({ actor: "other", session: "c", permissions: ["coordinate"] });
  const assign = (target = "consumer", expected = 0) =>
    producer("assign", {
      work: "billing",
      owner: target,
      problem: "invoice-task",
      expected,
      modules: ["invoice"],
    });
  assign();
  const stage = (family, edition, body, dependencies = []) =>
    producer("stageEdition", {
      family,
      edition,
      bytes: Buffer.from(body).toString("base64"),
      media: "text/plain",
      suite: family,
      properties: "amount",
      dependencies,
    });
  const publish = (family, edition, expected, extra = {}) =>
    producer("publish", { family, edition, expected, delta: "amount changed", ...extra });
  return { ...f, producer, owner, other, stage, publish, assign };
}
const dep = {
  work: "billing",
  family: "currency",
  property: "units",
  basis: "opened",
  reason: "Opened currency documentation.",
};
const delta = { family: "currency", expected: 0, delta: "amount changed" };

test("unassigned publishers and contacts keep clocks and receipt, impact and behavior separate", (t) => {
  const f = team(t);
  f.owner("depend", dep);
  f.producer("assign", {
    work: "producer-self",
    owner: "producer",
    problem: "local",
    expected: 0,
    modules: ["pricing"],
  });
  f.producer("depend", { ...dep, work: "producer-self", basis: "assumption" });
  const change = f.producer("reportChange", delta, "first");
  assert.equal(change.targets.length, 2);
  assert.equal(change.targets.find((row) => row.work === "producer-self").route, "local");
  const { request, exchange, possible } = change.targets.find((row) => row.work === "billing");
  assert.equal(possible, true);
  assert.equal(f.producer("channel", { exchange }).outreachMs, null);
  assert.equal(f.producer("reportChange", delta, "first").replayed, true);
  assert.throws(() => f.producer("reportChange", { ...delta, delta: "different" }, "first"), /KEY_REUSED/);
  assert.equal(f.other("inbox").requests.length, 0);
  assert.throws(() => f.other("acknowledge", { request }), /UNAVAILABLE/);
  const ping = () => {
    const response = f.owner("watch");
    assert.equal(response.items.length, 1);
    f.owner("confirmPing", { ping: response.items[0].ping });
    return response.items[0].step;
  };
  assert.equal(ping(), 0);
  f.advance(30000);
  assert.equal(ping(), 1);
  f.restart();
  f.advance(30000);
  assert.equal(ping(), 2);
  f.advance(5000);
  f.owner("acknowledge", { request });
  f.advance(25000);
  assert.equal(f.owner("watch").items.length, 0);
  const outcome = f.producer("channel", { exchange });
  assert.equal(outcome.messages[0].author, null);
  assert.equal(outcome.messages[1].replyTo, request);
  assert.equal(outcome.disposition, null);
  assert.deepEqual(outcome.impacts, []);
  assert.equal(f.producer("watch").items[0].receiptOnly, true);
  assert.throws(() => f.owner("capture", {}), /UNSUPPORTED/);
});

test("producer proposal, publication without permission from B and a counterproposal in B's channel", (t) => {
  const f = team(t);
  f.stage("currency", "c2", "cents");
  f.publish("currency", "c2", 0);
  f.owner("depend", { ...dep, basis: "retained", edition: "c2" });
  f.stage("currency", "c3", "decimal");
  const proposal = f.producer("propose", { ...delta, expected: 1, edition: "c3", opening: "Will you migrate?" });
  const { exchange, request } = proposal.targets[0];
  assert.equal(proposal.targets[0].possible, false);
  f.advance(800);
  const result = f.publish("currency", "c3", 1, { proposal: proposal.changeId });
  assert.equal(result.targets[0].exchange, exchange);
  assert.equal(f.producer("channel", { exchange }).outreachMs, -800);
  const counter = f.owner("send", {
    exchange,
    text: "Keep cents through Thursday?",
    replyTo: request,
    request: true,
  });
  assert.equal(f.owner("inbox").requests.length, 0);
  assert.equal(f.producer("inbox").requests[0].message, counter.message);
  f.producer("send", { exchange, text: "Agreed to Thursday.", replyTo: counter.message });
  assert.equal(f.producer("inbox").requests.length, 0);
  assert.equal(f.owner("channel", { exchange }).messages.length, 3);
  assert.equal(f.owner("checkReferences", { work: "billing" }).positions[0].reviewed, 1);
  f.owner("review", { exchange, disposition: "keep", reason: "Thursday target still accepts c2." });
  const checked = f.owner("checkReferences", { work: "billing" });
  assert.equal(checked.positions[0].reviewed, 2);
  assert.equal(checked.positions[0].edition, "c2");
  assert.throws(() => f.publish("currency", "c2", 1), /HEAD_MOVED/);
});

test("unanswered requests survive timeout and reassignment and cannot be discharged by the prior owner", (t) => {
  const f = team(t);
  f.owner("depend", dep);
  const change = f.producer("reportChange", delta);
  const { exchange, request } = change.targets[0];
  f.advance(121000);
  assert.ok(f.owner("inbox").requests[0].timedOut);
  assert.equal(f.owner("watch").items.length, 0);
  f.assign("other", 1);
  assert.throws(() => f.owner("acknowledge", { request }), /UNAVAILABLE/);
  assert.throws(() => f.owner("channel", { exchange }), /UNAVAILABLE/);
  const replacement = f.other("inbox").requests[0];
  assert.notEqual(replacement.message, request);
  assert.equal(replacement.generation, 2);
  f.other("acknowledge", { request: replacement.message });
  assert.equal(f.other("inbox").requests.length, 0);
});

test("indirect references, tracked file drift and a missing registry fail without any archive", (t) => {
  const f = team(t);
  f.owner("depend", dep);
  f.producer("assign", { work: "tax", owner: "other", problem: "audit", expected: 0, modules: ["tax"] });
  f.other("linkWork", { work: "tax", needs: "billing" });
  writeFileSync(join(f.tree, "input"), "one");
  f.producer("track", { family: "currency", path: "input" });
  assert.equal(f.producer("scan", { family: "currency" }).unchanged, true);
  writeFileSync(join(f.tree, "input"), "two");
  const observed = f.producer("scan", { family: "currency" });
  assert.equal(observed.targets.length, 2);
  assert.equal(f.owner("checkReferences", { work: "billing" }).changes.length, 1);
  assert.equal(f.owner("inbox").requests.length, 1);
  assert.equal(f.other("inbox").requests.length, 1);
  const name = readdirSync(f.home).find((path) => path.startsWith("registry-"));
  renameSync(join(f.home, name), join(f.path, "moved"));
  assert.throws(() => f.owner("inbox"), /UNAVAILABLE/);
});

test("a missed report, disappearance and reversion trigger separate reviews with a checked head", (t) => {
  const f = team(t);
  f.owner("depend", dep);
  const path = join(f.tree, "input");
  writeFileSync(path, "initial units");
  assert.throws(() => f.producer("track", { family: "currency", path: "other" }), /UNAUTHENTICATED/);
  f.producer("track", { family: "currency", path: "input" });
  const poll = () => pollSources(f.home, f.clock());
  assert.equal(poll().changed, 0);
  writeFileSync(path, "new units");
  assert.equal(poll().changed, 1);
  f.restart();
  assert.equal(poll().changed, 0);
  renameSync(path, path + ".lost");
  assert.equal(poll().changed, 1);
  writeFileSync(path, "initial units");
  assert.equal(poll().changed, 1);
  const check = () => f.owner("checkReferences", { work: "billing" });
  const items = check();
  assert.deepEqual(
    items.changes.map((c) => c.serial),
    [1, 2, 3],
  );
  assert.equal(items.positions[0].checked, 3);
  assert.equal(items.positions[0].reviewed, 0);
  const exchanges = items.changes.map((c) => c.review.exchange);
  const review = (i, params = {}) =>
    f.owner("review", {
      exchange: exchanges[i],
      reason: "Checked current version.",
      disposition: "keep",
      ...params,
    });
  assert.throws(() => review(0), /FENCED/);
  review(2);
  const dispute = review(1, { expectedHead: 3, disposition: "dispute" });
  review(0, { expectedHead: 3 });
  assert.equal(check().positions[0].reviewed, 1);
  assert.throws(() => review(1, { expectedHead: 3 }), /FENCED/);
  review(1, { expectedHead: 3, previous: dispute.review });
  assert.equal(check().positions[0].reviewed, 3);
  assert.equal(f.owner("inbox").requests.length, 3);
  revoke(f.home, f.producer.lease);
  writeFileSync(path, "after revocation");
  assert.equal(poll().checked, 0);
  assert.equal(f.owner("inbox").requests.length, 3);
});

test("an old registry cannot conceal requests by rolling back a previously valid checkpoint", (t) => {
  const f = team(t);
  f.owner("depend", dep);
  const current = join(
    f.home,
    readdirSync(f.home).find((file) => file.startsWith("registry-")),
  );
  const before = join(f.path, "before");
  copyFileSync(current, before);
  f.producer("reportChange", delta);
  assert.equal(f.owner("inbox").requests.length, 1);
  copyFileSync(before, current);
  f.restart();
  assert.throws(() => f.owner("inbox"), /FENCED/);
});

test("mixed pins, stale proof, adoption, current consumption and permanent withdrawal", (t) => {
  const f = team(t);
  const client = (permissions) =>
    f.client({ actor: "consumer", task: "billing", permissions: ["coordinate", ...permissions] });
  const operator = client(["accept"]);
  const witness = client(["witness"]);
  const verifier = client(["verify"]);
  f.stage("currency", "c2", "cents");
  f.publish("currency", "c2", 0);
  f.stage("invoice", "i4", "divide", ["c2"]);
  f.publish("invoice", "i4", 0);
  const roots = [{ family: "invoice", expected: 1 }];
  const seal = (roots, parent) => operator("seal", { work: "billing", roots, verifier: "release", parent });
  const first = seal(roots);
  const activate = (runId, expected) => operator("adopt", { runId, expected });
  activate(first.runId, 0);
  const load = (run, generation) =>
    run.manifest.pins.forEach((pin) =>
      witness("attestConsumption", {
        runId: run.runId,
        generation,
        edition: pin.edition,
        observed: pin.digest,
        manifest: run.digest,
      }),
    );
  const proof = (run, generation) => ({
    runId: run.runId,
    generation,
    manifest: run.digest,
    actualReads: run.manifest.pins.map((p) => p.edition),
    output: hash("output"),
    target: "demo",
    checks: ["release", "currency", "invoice"],
    passed: true,
    impactClear: true,
    governance: true,
    coverage: "complete",
  });
  const verify = (run, generation) => verifier("verifyOutput", proof(run, generation)).receipt;
  const accept = (run, generation, receipt) =>
    operator("commitAcceptance", {
      runId: run.runId,
      generation,
      output: hash("output"),
      target: "demo",
      receipt,
    });
  assert.throws(() => verify(first, 1), /INCOMPLETE/);
  load(first, 1);
  assert.throws(() => operator("verifyOutput", proof(first, 1)), /UNAUTHENTICATED/);
  const oldProof = verify(first, 1);
  f.stage("currency", "c3", "decimal");
  const change = f.publish("currency", "c3", 1);
  const { exchange, request } = change.targets[0];
  f.owner("acknowledge", { request });
  assert.throws(() => accept(first, 1, oldProof), /REVIEW_REQUIRED/);
  f.owner("review", { exchange, disposition: "keep", reason: "Target permits cents." });
  assert.throws(() => accept(first, 1, oldProof), /FENCED/);
  assert.equal(accept(first, 1, verify(first, 1)).accepted, hash("output"));
  assert.deepEqual(
    operator("resume", { runId: first.runId }).manifest.pins.map((p) => p.edition),
    ["c2", "i4"],
  );
  assert.throws(() => seal([...roots, { family: "currency" }]), /MIXED_PINS/);
  f.stage("invoice", "i5", "direct", ["c3"]);
  const invoice = f.publish("invoice", "i5", 1);
  f.owner("review", { exchange: invoice.targets[0].exchange, disposition: "migrate", reason: "Adopt c3." });
  const next = seal([{ family: "invoice", expected: 2 }], first.runId);
  activate(next.runId, 1);
  assert.throws(() => activate(next.runId, 1), /FENCED/);
  assert.throws(() => load(first, 1), /FENCED/);
  load(next, 2);
  const latest = verify(next, 2);
  f.producer("withdrawEdition", { family: "currency", edition: "c3", expected: 2, delta: "Wrong rounding." });
  assert.throws(() => accept(next, 2, latest), /UNAVAILABLE/);
  assert.throws(() => operator("resume", { runId: next.runId }), /UNAVAILABLE/);
  assert.equal(f.producer("inspect", { edition: "c3" }).bytes, undefined);
});

test("relay reads back both directions on celld and retries a committed post after a lost response", async (t) => {
  // Load the actual reducer through the same local TypeScript runner used in CI.
  const { reduce } = await import("../src/celld/domain/reducer.ts");
  const { query } = await import("../src/celld/domain/queries.ts");
  let state = null;
  let rev = 0;
  const events = [];
  function apply(operation, actorId, payload, commandId = "op" + (rev + 1)) {
    const outcome = reduce(
      state,
      {
        operation,
        actorId,
        payload,
        commandId,
        issuedAt: new Date().toISOString(),
        context: { teamRunId: "demo" },
        workspaceId: "workspace",
      },
      rev++,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome.rejection));
    state = outcome.state;
    for (const frame of outcome.events) events.push({ ...frame, sequence: events.length + 1 });
    return outcome.result;
  }
  apply("create_workspace", "producer", { name: "demo", description: "temporary" });
  apply("join_workspace", "consumer", {});
  const problem = apply("create_problem", "consumer", { title: "invoice", description: "units" }).problem.id;
  apply("claim_problem", "consumer", { problemId: problem });
  apply("declare_work_intent", "consumer", {
    problemId: problem,
    contractRefs: ["currency"],
    leaseUntil: "2099-01-01T00:00:00Z",
  });
  let fault = true;
  const hub = async (method, args) => {
    if (method === "readWorkspaceEvents")
      return { events: events.filter((e) => e.sequence > args.after).slice(0, 2) };
    const operation = method.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    if (args.command) {
      const value = apply(operation, args.agentId, args, args.command.id);
      if (fault && method === "postMessage") {
        fault = false;
        throw new Error("response lost");
      }
      return value;
    }
    return query(state, operation, args.agentId, args).result;
  };
  const relay = (actor) => ({
    permissions: [...access, "relay", "import"],
    actor,
    hubId: actor,
    hubURL: "http://127.0.0.1:1/mcp/modern",
    workspace: "workspace",
    hubTeam: "demo",
    families: ["currency"],
  });
  const f = fixture(t, { policy });
  const a = f.client(relay("producer"));
  const b = f.client(relay("consumer"));
  a("assign", { work: "billing", owner: "consumer", problem, expected: 0, modules: ["invoice"] });
  b("depend", dep);
  const target = a("reportChange", { ...delta, opening: "Check units." }).targets[0];
  const flush = (who) => deliverQueue(who, () => ({ hub }));
  const initial = await flush(a);
  assert.equal(initial.reported.length, 1);
  assert.equal(initial.failed.length, 1);
  assert.equal((await flush(a)).stored.length, 1);
  assert.equal(state.channels[problem].length, 1);
  b("acknowledge", { request: target.request });
  assert.equal((await flush(b)).stored.length, 1);
  assert.deepEqual(
    state.channels[problem].map((m) => m.agentId),
    ["producer", "consumer"],
  );
  const impact = await readImpact(
    hub,
    { agentId: "consumer", workspaceId: "workspace" },
    initial.reported[0].impacts[0],
  );
  assert.equal(impact.impact.status, "pending");
  assert.equal(impact.impact.severity, "advisory");
  assert.equal(impact.change.changeId, initial.reported[0].externalChange);
  const received = await receiveImpact(b, impact.impact.impactId, () => ({ hub }));
  assert.equal(received.impact, impact.impact.impactId);
  assert.equal((await receiveImpact(b, received.impact, () => ({ hub }))).replayed, true);
  assert.equal(b("channel", { exchange: target.exchange }).impacts.length, 1);
  await assert.rejects(() => receiveImpact(a, received.impact, () => ({ hub })), /UNAVAILABLE/);
  assert.equal((await flush(a)).stored.length, 0);
});
