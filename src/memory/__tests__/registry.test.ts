import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deliverOnce, pollSource } from "../notify.js";
import { observe } from "../launcher.js";
import { hash, revoke, uid } from "../core.js";
import { fixture, type Actor, type Fixture } from "./fixture.js";

let f: Fixture;
let a: Actor, b: Actor, outsider: Actor;
let c2: any, c3: any, opening: any;
function stage(family: string, edition: string, body: string, depends: any[] = []) {
  return a.one("stageEdition", { family, edition, body, depends, digest: hash(body), property: "units", suite: "units-test" });
}
function publish(edition: string, expected: number, family = "amount") {
  return a.one("publish", { family, edition, expected, summary: "Change units", property: "units" });
}
const assignment = { work: "invoice", owner: "B", channel: "billing", generation: 0, modules: ["invoice"] };
function seal(roots: any[], parent?: string) {
  return b.one("seal", { work: "invoice", tree: hash("tree"), environment: "fixture", roots, parent }) as any;
}
beforeEach(() => {
  f = fixture();
  a = f.bind("A", ["assign", "publish", "coordinate"]);
  b = f.bind("B", ["coordinate", "seal", "attest"]);
  outsider = f.bind("unrelated", ["coordinate"]);
  a.one("assign", assignment);
  c2 = stage("amount", "c2", "cents");
  publish("c2", 0);
  b.one("reference", { kind: "opened", work: "invoice", family: "amount", edition: "c2" });
  c3 = stage("amount", "c3", "decimal");
});
afterEach(() => f.clean());

describe("publication and addressed reviews without the memory archive", () => {
  it("makes an authorized native document opening a possible dependency without any capture grant", () => {
    a.one("assign", { ...assignment, work: "control", owner: "C", channel: "control" });
    const reader = f.bind("C", ["coordinate"], { host: "claude", session: "reader",
      references: [{ work: "control", family: "amount", edition: "c2", file: "public.txt" }] });
    const read = (file_path: string) => observe(reader.profile, { cwd: f.cwd, session_id: "reader",
      hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "open", tool_input: { file_path } });
    read("private.txt");
    expect(a.one("previewImpact", { family: "amount", edition: "c3", expected: 1, summary: "decimal" }).owner).toBe("B");
    read("public.txt");
    publish("c3", 1);
    expect(reader.one("inbox")).toMatchObject({ author: "workspace", recipient: "C" });
    expect(reader.one("reviews").label).toBe("possible");
    expect(() => reader.call("sessions")).toThrow("UNSUPPORTED");
  });
  it("links an exact advance opening to a later publication without restarting its reminder", () => {
    const request = { family: "amount", edition: "c3", expected: 1, summary: "decimal units", opening: "Can your importer switch?" };
    const draft = a.one("propose", request);
    const signal = b.one("signals");
    expect(signal.author).toBe("A");
    f.advance(1000);
    expect(() => a.one("publish", { ...request, summary: "changed", proposal: draft.change })).toThrow("FENCED");
    const result = a.one("publish", { ...request, proposal: draft.change });
    expect((result.affected as any[])[0].outreachMs).toBe(-1000);
    expect((result.affected as any[])[0].messages).toHaveLength(1);
    expect(b.call("signals").items).toHaveLength(0);
  });

  it("catches a delayed open across a change and a rollback without reviving old pings", () => {
    a.one("assign", { ...assignment, owner: "unrelated", work: "delayed", channel: "other" });
    publish("c3", 1);
    publish("c2", 2);
    expect(outsider.call("inbox").items).toHaveLength(0);
    const old = { kind: "opened", work: "delayed", family: "amount", edition: "c2" };
    outsider.one("reference", old);
    expect(outsider.call("signals").items).toHaveLength(2);
    outsider.one("reference", old);
    expect(outsider.call("signals").items).toHaveLength(0);
    expect(outsider.call("inbox").items).toHaveLength(2);
  });

  it("hands an addressed interruption to a bound recipient and checks cancellation before the next attempt", async () => {
    publish("c3", 1);
    const sent: any[] = [];
    await deliverOnce(b.profile, f.cwd, async (body, target) => {
      sent.push({ ...target, ...JSON.parse(body) });
      throw new Error("route offline");
    });
    expect(sent[0].channel).toBe("billing");
    const m = b.one("inbox");
    b.one("send", { generation: 1, review: m.review, replyTo: m.id, body: "seen", disposition: "seen" });
    await deliverOnce(b.profile, f.cwd, async () => { sent.push("late"); });
    expect(sent).toHaveLength(1);
  });
  it("publishes before outreach, alerts a possible match at 0/30/60 and stops receipt-only reminders", () => {
    const key = uid();
    const args = { family: "amount", edition: "c3", expected: 1, summary: "decimal units" };
    const first = a.one("publish", args, "private", key);
    expect(a.one("publish", args, "private", key)).toEqual(first);
    expect(() => a.one("publish", { ...args, summary: "changed" }, "private", key)).toThrow("KEY_REUSED");
    expect(() => publish("c3", 1)).toThrow("HEAD_MOVED");
    const review = (first.affected as any[])[0];
    expect(review).toMatchObject({ owner: "B", label: "possible", outreachMs: null, channel: "billing" });
    const request = b.one("inbox");
    expect(request.author).toBe("workspace");
    expect(outsider.call("inbox").items).toEqual([]);
    expect(outsider.call("reviews").items).toEqual([]);
    expect(b.one("signals").number).toBe(0);
    expect(b.call("signals").items).toEqual([]);
    f.advance(30000);
    expect(b.one("signals").number).toBe(1);
    expect(() => outsider.one("send", { review: request.review, generation: 1, replyTo: request.id, body: "Seen" })).toThrow("FENCED");
    expect(() => a.one("send", { review: request.review, generation: 1, replyTo: request.id, body: "Seen" })).toThrow("UNAVAILABLE");
    f.advance(30000);
    expect(b.one("signals").number).toBe(2);
    f.advance(5000);
    const contact = a.one("send", { review: request.review, generation: 1, body: "Recheck division." });
    const receipt = b.one("send", { review: request.review, generation: 1, replyTo: contact.id, body: "Seen", disposition: "seen" });
    f.advance(25000);
    expect(b.call("signals").items).toHaveLength(0);
    expect(b.call("inbox").items).toHaveLength(0);
    expect(a.call("signals").items).toHaveLength(0);
    const readback = a.one("reviews") as any;
    expect(readback.messages[0].ack).toBe(receipt.id);
    expect(readback.messages[2].author).toBe("B");
    expect(readback.outreachMs).toBe(65000);
    expect(readback.reviewed).toBeUndefined();
    expect(() => a.call("sessions")).toThrow("UNSUPPORTED");
  });

  it("keeps the return question separate, skips missed intervals and transfers unresolved work", () => {
    publish("c3", 1);
    const m = b.one("inbox");
    const first = b.one("send", { review: m.review, generation: 1, replyTo: m.id,
      request: true, body: "Can c2 stay active?", disposition: "dispute" });
    expect(a.one("signals")).toMatchObject({ number: 0, message: first.id });
    f.advance(91000);
    expect(a.one("signals").number).toBe(3);
    f.advance(30000);
    expect(a.call("signals").items).toHaveLength(0);
    expect((a.one("reviews").messages as any[])[1].overdue).toBe(true);
    expect(b.call("signals").items).toHaveLength(0);
    a.one("send", { generation: 1, review: m.review, replyTo: first.id,
      body: "Keep the old target until Thursday", request: true });
    const next = b.one("signals");
    expect(next.number).toBe(0);
    a.one("assign", { ...assignment, generation: 1, owner: "unrelated" });
    expect(b.call("inbox").items).toHaveLength(0);
    expect(() => b.one("send", { generation: 1, review: m.review, body: "late", replyTo: next.message })).toThrow("FENCED");
    const replacement = outsider.one("signals");
    expect(replacement).toMatchObject({ number: 0, generation: 2, author: "workspace" });
    outsider.one("send", { generation: 2, review: m.review, body: "different consumer",
      replyTo: replacement.message, disposition: "not_applicable" });
    expect(a.one("reviews").reviewed).toBeTruthy();
  });

  it("follows indirect and shared assumption dependencies and exposes an unassigned work item", () => {
    a.one("assign", { ...assignment, work: "tax", owner: undefined, inputs: ["invoice"] });
    a.one("assign", { ...assignment, work: "form", owner: "A", assumptions: ["unit"] });
    const delta = a.one("publish", { family: "amount", edition: "c3", expected: 1,
      summary: "Units revised", assumptions: ["unit"] });
    expect(delta.affected).toHaveLength(3);
    expect(delta.affected).toEqual(expect.arrayContaining([
      expect.objectContaining({ work: "tax", unassigned: true }),
      expect.objectContaining({ work: "form", selfCheck: true }),
    ]));
  });
});

describe("sealed editions, fenced consumption and conditional verification", () => {
  it("refuses mixed dependencies, leaves pins unchanged and requires a successor for adoption", () => {
    const inv = stage("invoice", "i4", "legacy", [c2]);
    publish("i4", 0, "invoice");
    const run = seal([{ family: "invoice", expected: 1 }]);
    const attempt = { run: run.id, generation: 1, manifest: run.digest };
    expect(() => b.one("attestConsumption", { ...attempt, pin: c2, property: "units", observed: c3.digest })).toThrow("MIXED_PINS");
    b.one("attestConsumption", { ...attempt, pin: c2, property: "units", observed: c2.digest });
    const affected = publish("c3", 1).affected as any[];
    expect(affected[0].label).toBe("confirmed");
    expect(affected).toHaveLength(1);
    expect(() => seal([{ family: "invoice", expected: 1 }, { family: "amount", expected: 2 }], run.id)).toThrow("MIXED_PINS");
    const state = b.one("checkReferences", { run: run.id }) as any;
    expect(state.run.pins).toEqual([c2, inv]);
    expect(state.positions[0]).toMatchObject({ checked: 2, available: "c3", loaded: c2 });
    stage("invoice", "i5", "new units", [c3]);
    publish("i5", 1, "invoice");
    const successor = seal([{ family: "invoice", expected: 2 }], run.id);
    expect(b.one("adopt", { ...attempt, successor: successor.id }).generation).toBe(2);
    expect(() => b.one("adopt", { ...attempt, successor: successor.id })).toThrow("FENCED");
    expect((b.one("checkReferences", { run: run.id }).run as any).digest).toBe(run.digest);
    expect(() => b.one("attestConsumption", { ...attempt, pin: inv, property: "units", observed: inv.digest })).toThrow("FENCED");
  });

  it("retains permission to use an allowed old edition, blocks stale proofs and stops on withdrawal", () => {
    const check = f.bind("verifier", ["verify"]);
    const release = f.bind("authority", ["release"]);
    const run = seal([{ family: "amount", expected: 1 }]);
    const attempt = { run: run.id, generation: 1, manifest: run.digest };
    const result = { ...attempt, output: hash("output"), target: "legacy" };
    const tested = { ...result, suite: "units-test", allowed: [c2], passed: true,
      governanceCurrent: true, impactsClear: true, coverageComplete: true };
    expect(() => check.one("verifyOutput", tested)).toThrow("UNVERIFIED");
    b.one("attestConsumption", { ...attempt, pin: c2, observed: c2.digest, property: "units" });
    const before = check.one("verifyOutput", tested);
    publish("c3", 1);
    expect(() => release.one("commitAcceptance", { ...result, proof: before.id })).toThrow("FENCED");
    const current = check.one("verifyOutput", tested);
    expect(() => release.one("commitAcceptance", { ...result, output: hash("altered"), proof: current.id })).toThrow("FENCED");
    expect(release.one("commitAcceptance", { ...result, proof: current.id }).proof).toBe(current.id);
    const last = check.one("verifyOutput", tested);
    revoke(f.dir, check.key);
    expect(() => release.one("commitAcceptance", { ...result, proof: last.id })).toThrow("FENCED");
    a.one("withdrawEdition", { family: "amount", edition: "c2", expected: 2, summary: "rounding failure" });
    expect(() => release.one("commitAcceptance", { ...result, proof: last.id })).toThrow("WITHHELD");
    expect(() => publish("c2", 3)).toThrow("WITHHELD");
    expect((b.one("checkReferences", { run: run.id }).positions as any[])[0].withdrawn).toBe(true);
  });

  it("rejects a proof issued between proposal and publication and demands a fresh consumption after reassignment", () => {
    const run = seal([{ family: "amount", expected: 1 }]);
    const attempt = { run: run.id, manifest: run.digest, generation: 1 };
    const verifier = f.bind("verifier", ["verify"]);
    const release = f.bind("release", ["release"]);
    const result = { ...attempt, output: hash("binary"), target: "legacy" };
    const proof = { ...result, suite: "units-test", allowed: [c2], passed: true,
      governanceCurrent: true, impactsClear: true, coverageComplete: true };
    const announcement = { family: "amount", edition: "c3", expected: 1, summary: "change", opening: "Check units" };
    const draft = a.one("propose", announcement);
    b.one("attestConsumption", { ...attempt, pin: c2, observed: c2.digest, property: "units" });
    const first = verifier.one("verifyOutput", proof);
    a.one("publish", { ...announcement, proposal: draft.change });
    expect(() => release.one("commitAcceptance", { ...result, proof: first.id })).toThrow("FENCED");
    a.one("assign", { ...assignment, generation: 1, owner: "unrelated" });
    a.one("assign", { ...assignment, generation: 2 });
    expect(() => verifier.one("verifyOutput", proof)).toThrow("UNVERIFIED");
  });

  it("detects source drift even without an impact and never updates a loaded manifest implicitly", () => {
    const run = seal([{ family: "amount", expected: 1 }]);
    const observed = { family: "amount", observed: hash("draft") };
    writeFileSync(join(f.cwd, "amount.txt"), "draft");
    expect((pollSource(b.profile, f.cwd, "amount", "amount.txt") as any).affected).toHaveLength(1);
    expect(b.one("observeSource", observed).unchanged).toBe(true);
    const current = b.one("checkReferences", { run: run.id }) as any;
    expect(current.positions[0]).toMatchObject({ available: "c2", pinned: c2, loaded: null, reviewed: 1, checked: 2 });
    expect(() => b.one("attestConsumption", { run: run.id, generation: 1, manifest: run.digest,
      pin: c2, observed: c2.digest, property: "units" })).toThrow("WITHHELD");
  });
});
