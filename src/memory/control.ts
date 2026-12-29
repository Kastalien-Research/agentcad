import { authenticate, openAuthority, permit, type Context } from "./authority.js";
import {
  atomic,
  canonical,
  expect,
  mac,
  parse,
  request,
  required,
  row,
  run,
  schema,
  uid,
  type Call,
} from "./kernel.js";
import { coordinationOps, coordinationReads, registry } from "./registry.js";

// Registry transactions never attach a history file. A missing archive or an
// exhausted body quota cannot take down the channel or acknowledge a request.
export function control(ctx: Context, call: Call) {
  expect(Object.hasOwn(coordinationOps, call.op), "UNSUPPORTED");
  permit(ctx, coordinationOps[call.op]);
  const { db, access, project } = ctx;
  const fingerprint = mac(project.key, [call.op, call.params]);
  if (coordinationReads.has(call.op)) return registry(ctx, call.op, call.params);
  const prior = row<{ fingerprint: string; receipt: string }>(
    db,
    "SELECT fingerprint,receipt FROM commands WHERE principal=? AND nonce=?",
    access.key,
    call.requestId,
  );
  if (prior) {
    expect(prior.fingerprint === fingerprint, "KEY_REUSED");
    return JSON.parse(prior.receipt);
  }
  const response = registry(ctx, call.op, call.params);
  run(db, "INSERT INTO commands VALUES(?,?,?,?)", access.key, call.requestId, fingerprint, canonical(response));
  return response;
}
export function command(
  home: string,
  token: string,
  op: string,
  params: unknown,
  requestId = uid(),
  now = Date.now(),
) {
  const call = parse(request, { schema, requestId, op, params });
  const db = openAuthority(home);
  try {
    return atomic(db, () => control(authenticate(db, home, token, now), call));
  } finally {
    db.close();
  }
}
