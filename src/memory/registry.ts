import { z } from "zod";
import { type Context, type Role, advance, attach, canonical, check, commit, key, tag } from "./trust.js";
import { assign, channel, disposition, mailbox, opening, poll, referenceUse, reply } from "./exchanges.js";
import {
  accept,
  adopt,
  announce,
  checkReferences,
  compare,
  compatibility,
  consume,
  editions,
  inspect,
  ownerFamily,
  preview,
  publish,
  resolve,
  seal,
  stage,
  verifyOutput,
  withdrawEdition,
} from "./editions.js";

type Handler = (ctx: Context, params: unknown) => unknown;
type Operation = { role: Role; handler: Handler; write: boolean };
const write = (role: Role, handler: Handler): Operation => ({ role, handler, write: true });
const read = (role: Role, handler: Handler): Operation => ({ role, handler, write: false });
export const operations: Record<string, Operation> = {
  family: write("assign", ownerFamily),
  assign: write("assign", assign),
  depend: write("coordinate", referenceUse),
  announce: write("publish", announce),
  open: write("coordinate", opening),
  reply: write("coordinate", reply),
  channel: read("coordinate", channel),
  review: write("coordinate", disposition),
  poll: read("coordinate", poll),
  stageEdition: write("publish", stage),
  previewImpact: read("publish", preview),
  publish: write("publish", publish),
  withdraw: write("publish", withdrawEdition),
  checkReferences: write("coordinate", checkReferences),
  resolve: read("run", resolve),
  seal: write("run", seal),
  adopt: write("run", adopt),
  inspect: read("coordinate", inspect),
  compare: read("coordinate", compare),
  compatibility: write("verify", compatibility),
  attestConsumption: write("executor", consume),
  verifyOutput: write("verify", verifyOutput),
  commitAcceptance: write("accept", accept),
};

export function withRegistry<T>(ctx: Context, action: () => T, mutate = true) {
  check(ctx.policy.features.includes("coordination"), "UNSUPPORTED");
  const registry = attach(ctx, "r", "registry");
  return commit(ctx, [registry], () => {
    if (registry.fresh) ctx.db.db.exec(mailbox + ";" + editions);
    const result = action();
    if (mutate) advance(ctx, registry);
    return result;
  });
}
export function coordinate(ctx: Context, op: string, params: unknown, requestId: string) {
  check(Object.hasOwn(operations, op), "UNSUPPORTED");
  const { role, handler, write: mutates } = operations[op];
  ctx.require(role);
  return withRegistry(
    ctx,
    () => {
      if (!mutates) return handler(ctx, params);
      const fp = tag(ctx.secret, op, params);
      const { actor } = ctx.grant;
      const receipt = ctx.db.one<{ fp: string; result: string }>(
        "SELECT * FROM r.receipts WHERE actor=? AND key=?",
        actor,
        requestId
      );
      if (receipt) {
        check(receipt.fp === fp, "KEY_REUSED");
        return JSON.parse(receipt.result);
      }
      const response = handler(ctx, params);
      ctx.db.run("INSERT INTO r.receipts VALUES(?,?,?,?)", actor, key.parse(requestId), fp, canonical(response));
      return response;
    },
    mutates || op === "poll"
  );
}
