import { expect, test } from "vitest";
import { fixture, policy } from "./fixture.js";
import { sha, configure } from "../trust.js";
const delta = { summary: "Units", opening: "Can you switch?", check: "Check decimals." };
test("advance notice reused only for the same publication, exact actor and material delta", () => {
  const f = fixture();
  try {
    const a = f.handle(f.bind("a").profile);
    const b = f.handle(f.bind("b").profile);
    a("reviewFamily", { family: "currency", owner: "a", suite: "test" });
    a("reviewAssign", { task: "invoice", owner: "b", expected: 0, modules: ["service"] });
    b("reviewDepend", { task: "invoice", family: "currency", basis: "opened", property: "unit" });
    const planned = { family: "currency", edition: "v1", delta };
    a("reviewStageEdition", { family: "currency", edition: "v1", bytes: "cents" });
    const notice = a("reviewAnnounce", planned);
    b("reviewReply", { request: notice.affected[0].request, message: "Seen" });
    f.now.ms += 100;
    expect(() =>
      a("reviewPublish", {
        ...planned,
        delta: { ...delta, summary: "new delta" },
        expected: 0,
        proposal: notice.id,
      })
    ).toThrow("FENCED");
    const live = a("reviewPublish", { ...planned, expected: 0, proposal: notice.id });
    expect(live.affected[0].request).toBe(notice.affected[0].request);
    expect(b("reviewPoll").waiting).toEqual([]);
    expect(a("reviewChannel", { exchange: live.affected[0].exchange }).producerDelayMs).toBe(-100);
  } finally {
    f.close();
  }
});
test("active steering stops on a live withdrawal without a message or repin", () => {
  const f = fixture();
  try {
    const a = f.handle(f.bind("a").profile);
    a("reviewFamily", { family: "currency", owner: "a", suite: "test" });
    a("reviewAssign", { task: "invoice", owner: "a", expected: 0, modules: ["invoice"] });
    a("reviewStageEdition", { family: "currency", edition: "v1", bytes: "cents" });
    a("reviewPublish", { family: "currency", edition: "v1", expected: 0, delta });
    const sealed = a("reviewSeal", { task: "invoice", roots: [{ family: "currency", expected: 1 }] });
    const run = sealed.manifest.run;
    const b = f.handle(f.bind("a", { run, session: "bound-session" }).profile);
    b("report", {
      statement: "Try proxy",
      claim: {
        subject: "network",
        predicate: "route",
        value: "proxy",
        terms: ["proxy"],
        falsifier: "Inspect host",
        validForSeconds: 1800,
        evidence: [],
      },
    });
    const suggest = () => b("suggest", { terms: ["invoice"], strength: "full", catalog: "v1" }).items[0].tools[0];
    expect(suggest()).toBe("testAmount");
    a("reviewAttestConsumption", { run, digest: sealed.digest, attempt: 1, observed: { v1: sha("cents") } });
    expect(suggest()).toBe("traceProxy");
    a("reviewWithdraw", { edition: "v1", reason: "withdrawn" });
    expect(suggest()).toBe("testAmount");
    expect(b("state").items[0].status).toBe("stale");
  } finally {
    f.close();
  }
});
test("deletion works when disabled and unapproved classes or agent-shaped controls never reach disk", () => {
  const f = fixture();
  try {
    const a = f.handle(f.bind("a", { standing: ["result"] }).profile);
    const b = f.handle(f.bind("b", { roles: ["read"], audiences: ["project"] }).profile);
    const capture = { kind: "result", native: "a", body: { type: "text", value: "approved" } };
    const first = a("capture", capture);
    expect(() => a("capture", { ...capture, native: "other", actor: "b" })).toThrow();
    expect(() =>
      a("capture", {
        ...capture,
        native: "encoded",
        body: { type: "text", value: Buffer.from("SECRET20!").toString("base64") },
      })
    ).toThrow("WITHHELD");
    configure(f.home, {});
    a("withdrawEvidence", { ref: first.ref });
    configure(f.home, policy);
    expect(() => b("read", { ref: first.publication }, "project")).toThrow("UNAVAILABLE");
    expect(a("capture", capture).ref).toBeNull();
  } finally {
    f.close();
  }
});
