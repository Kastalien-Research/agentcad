/**
 * Cooperating-host research port. No network calls, inferred receipts, or
 * model submission. Both arms use the same packet. Only the offered cards
 * differ. The host must check governance again at its own dispatch boundary.
 */
import { z } from "zod";
import {
  type Context,
  allow,
  canonical,
  fingerprint,
  id,
  one,
  requireThat,
  transact,
  uid,
} from "./authority.js";
import { packet, suggestions, suggestParams } from "./feedback.js";
import { audience } from "./intake.js";
import { activeScope } from "./registry.js";
import { events } from "./vault.js";

const trial = z
  .object({
    audience: z.enum(["personal", "project"]),
    gate: z.literal("clear"),
    epoch: id,
    attempt: id,
    arm: z.enum(["C", "D"]),
    query: suggestParams.omit({ strategy: true, ref: true }),
    capacity: z.literal("available"),
  })
  .strict();
export type Trial = z.input<typeof trial>;
function assemble(ctx: Context, input: Trial) {
  allow(ctx, "read");
  const p = trial.parse(input);
  requireThat(
    ctx.policy.models &&
      ctx.policy.packets &&
      ctx.policy.state &&
      ctx.grant.destination === "local-host" &&
      ctx.grant.task &&
      activeScope(ctx),
    "UNSUPPORTED",
  );
  const v = audience(ctx, p.audience);
  const list = events(ctx, v);
  const state = packet(ctx, v, list, p.epoch);
  const cards = suggestions(ctx, v, list, { ...p.query, strategy: p.arm === "D" ? "full" : "shadow" });
  const epoch = list.filter((e) => e.actor === ctx.grant.actor && e.kind === "reset").at(-1)?.ref;
  const exposure = { state, evidence: cards.evidence, tools: cards.tools };
  const decision = fingerprint([
    p,
    v.vault,
    ctx.identity,
    ctx.epoch,
    activeScope(ctx),
    list.at(-1)?.ref,
    epoch,
    exposure,
  ]);
  requireThat(
    !cards.staleCatalog && (!cards.claim || state.claims.some((c) => "ref" in c && c.ref === cards.claim)),
    "INCOMPLETE",
  );
  return { decision, exposure };
}
export function prepareTrial(file: string, input: Trial) {
  return transact(file, "packet", (ctx) => {
    const { decision, exposure } = assemble(ctx, input);
    const ticket = uid();
    const receipt = {
      decision,
      identity: ctx.identity,
      expires: Math.min(ctx.grant.expires, ctx.now + 30000),
    };
    ctx.db.prepare("INSERT INTO controls VALUES(?,'built',?,?)").run(ticket, canonical(receipt), ctx.now);
    return {
      ticket,
      packetDigest: fingerprint(exposure.state),
      cardsDigest: fingerprint([exposure.evidence, exposure.tools]),
    };
  });
}
export function releaseTrial(file: string, input: Trial, ticket: string) {
  return transact(file, "packet", (ctx) => {
    const prior = one<{ payload: string }>(
      ctx.db,
      "SELECT payload FROM controls WHERE event=? AND kind='built'",
      id.parse(ticket),
    );
    requireThat(prior, "STALE_VIEW");
    const receipt = JSON.parse(prior.payload);
    const { decision, exposure } = assemble(ctx, input);
    requireThat(
      receipt.decision === decision && receipt.identity === ctx.identity && receipt.expires > ctx.clock(),
      "STALE_VIEW",
    );
    ctx.db
      .prepare("UPDATE controls SET kind='offered',payload=? WHERE event=?")
      .run(
        canonical({ identity: ctx.identity, digest: fingerprint(exposure), expires: receipt.expires }),
        ticket,
      );
    return exposure;
  });
}
/** Only a trusted transport witness can attest observed inclusion. A missing
 * callback after release is an offer of unknown outcome, never a delivery. */
export function witnessTrial(
  file: string,
  ticket: string,
  observed: unknown,
  stage: "included" | "submitted",
) {
  return transact(file, "packet", (ctx) => {
    const row = one<{ kind: string; payload: string }>(
      ctx.db,
      "SELECT kind,payload FROM controls WHERE event=?",
      id.parse(ticket),
    );
    requireThat(
      row &&
        ((stage === "included" && row.kind === "offered") ||
          (stage === "submitted" && row.kind === "included")),
      "FENCED",
    );
    const data = JSON.parse(row.payload);
    requireThat(
      data.identity === ctx.identity && data.expires > ctx.clock() && data.digest === fingerprint(observed),
      "FENCED",
    );
    ctx.db.prepare("UPDATE controls SET kind=? WHERE event=?").run(stage, ticket);
    return { stage, ticket };
  });
}
