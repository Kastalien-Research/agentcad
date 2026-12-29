// Explicit foreground adapter for cooperating clients. One NDJSON record per
// wake or returned reply. Emission is not a receipt, action or Hub disposition.
import { setTimeout as delay } from "node:timers/promises";
import { invoke, request } from "./memory.mjs";

const root = process.argv[2];
const key = process.env.UC_REVIEW_KEY;
if (!root || !key) throw Error("UNAUTHENTICATED");
const seen = new Set();
const emit = record => process.stdout.write(JSON.stringify(record) + "\n");
const run = (op,params={}) => invoke(root,key,request(op,params));
const works = process.argv.slice(3).filter(arg=>arg.startsWith("--work=")).map(arg=>arg.slice(7));
let pollAt = 0;
function collect(op) {
  const items = [];
  let after = 0;
  for (;;) {
    const page = run(op,{after});
    items.push(...page.items);
    if (!page.truncated) return items;
    after = op === "inbox" ? items.at(-1).position : items.length;
  }
}
do {
  if (works.length && Date.now() >= pollAt) {
    for (const work of works) {
      try {
        const {receipt} = run("checkReferences",{work});
        for (const ref of receipt.references) {
          if (ref.changes.length || ref.drift && !seen.has(ref.drift)) {
            emit({type:"source_change",work,...ref});
            if (ref.drift) seen.add(ref.drift);
          }
        }
      } catch { emit({type:"source_unavailable",work}); }
    }
    pollAt = Date.now() + 30000;
  }
  run("tick");
  const items = collect("inbox");
  // Restart may revisit outstanding dispatches. Coalesce missed intervals.
  for (const item of new Map(items.map(r=>[r.request,r])).values()) {
    if (!seen.has(item.id)) emit({type:"request",...item});
    seen.add(item.id);
  }
  const active = collect("outstanding");
  for (const review of active) {
    if (!review.routed || !review.owner) {
      const routeId = review.exchange + review.owner + review.routed;
      if (!seen.has(routeId)) emit({type:"route_unavailable",exchange:review.exchange});
      seen.add(routeId);
      continue;
    }
    if (review.ack && !seen.has(review.ack)) {
      emit({type:"response",exchange:review.exchange,message:review.ack});
      seen.add(review.ack);
    }
  }
  if (process.argv.includes("--once")) break;
  await delay(300);
} while (true);
