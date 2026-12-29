import { createServer } from "node:net";
import { chmodSync, existsSync, lstatSync, unlinkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorize, openAuthority, requireAccess, publisher } from "./authority.mjs";
import {
  schema,
  parse,
  id,
  z,
  check,
  transaction,
  canonical,
  run,
  rows,
  get,
  uuid,
  hash,
  Fault,
  QueryFault,
  decode,
} from "./primitives.mjs";
import { register, registryOps, registryReads } from "./registry.mjs";
import { reminders, dispatch } from "./channels.mjs";

const wire = schema({
  schema: z.literal("uc.memory/1"),
  token: z.string().length(64),
  requestId: id,
  op: id,
  params: z.record(z.unknown()),
});

function withRegistry(db, home, ctx, operation) {
  const file = join(home, "registry-" + hash(ctx.group) + ".sqlite");
  check(ctx.registry && lstatSync(file, { throwIfNoEntry: false })?.isFile(), "UNAVAILABLE");
  run(db, "ATTACH DATABASE ? AS workspace", file);
  db.exec("PRAGMA workspace.secure_delete=ON");
  check(
    get(db, "PRAGMA workspace.user_version").user_version === 1 &&
      get(db, "PRAGMA workspace.journal_mode").journal_mode === "delete" &&
      get(db, "SELECT 1 FROM workspace.incarnation WHERE id=? AND stamp=?", ctx.registry.id, ctx.registry.stamp),
    "FENCED",
  );
  // Authorization, registry receipts, pings and the external freshness stamp
  // participate in the same rollback journal transaction.
  const count = () => get(db, "SELECT total_changes() n").n;
  const before = count();
  const result = operation();
  if (count() !== before) {
    const stamp = uuid();
    run(db, "UPDATE workspace.incarnation SET stamp=?", stamp);
    run(db, "UPDATE main.registries SET stamp=? WHERE cohort=?", stamp, ctx.group);
  }
  return result;
}
function coordination(db, home, ctx, request) {
  const { op, params, requestId } = request;
  requireAccess(ctx, op === "pending" ? "gate" : "coordinate", "coordination");
  return withRegistry(db, home, ctx, () => {
    if (op === "watch") {
      reminders(db, ctx.time, ctx.policy);
      return { items: dispatch(db, ctx) };
    }
    if (registryReads.includes(op)) return register(db, ctx, op, params);
    const fingerprint = hash(canonical({ op, params }));
    const receipt = get(db, "SELECT * FROM receipts WHERE actor=? AND request=?", ctx.lease, requestId);
    if (receipt) {
      check(receipt.fingerprint === fingerprint, "KEY_REUSED");
      return { ...JSON.parse(receipt.response), replayed: true };
    }
    const result = register(db, ctx, op, params);
    run(db, "INSERT INTO receipts VALUES(?,?,?,?)", ctx.lease, requestId, fingerprint, canonical(result));
    return result;
  });
}

// Run independently of the message transport. Poll only files explicitly
// authorized and registered under a current publisher lease. This catches
// latest-state drift even if neither publisher nor recipient has a watch open.
export function pollSources(home, time = Date.now()) {
  const owner = openAuthority(home);
  const outcome = { changed: 0, unavailable: 0, checked: 0 };
  let leases;
  try {
    leases = rows(
      owner,
      "SELECT lease FROM grants WHERE expires>? AND json_array_length(binding,'$.trackedPaths')>0",
      time,
    );
  } finally {
    owner.close();
  }
  for (const { lease } of leases) {
    const db = openAuthority(home);
    try {
      const observations = transaction(db, () => {
        const ctx = publisher(db, lease, time);
        if (!ctx.policy.pollMs || !ctx.policy.features.includes("coordination")) return [];
        return withRegistry(db, home, ctx, () =>
          rows(db, "SELECT family FROM tracks WHERE lease=?", lease).map((track) =>
            register(db, ctx, "scan", track),
          ),
        );
      });
      outcome.checked += observations.length;
      outcome.changed += observations.filter((item) => !item.unchanged).length;
    } catch {
      outcome.unavailable++;
    } finally {
      db.close();
    }
  }
  return outcome;
}

export function handle(home, input, clock = Date.now, archive) {
  const request = parse(wire, input);
  const db = openAuthority(home);
  try {
    return transaction(db, () => {
      const ctx = authorize(db, request.token, clock(), request);
      const { op, params, requestId } = request;
      let result;
      if (op === "capabilities") {
        parse(schema({}), params);
        const coordination =
          ctx.policy.features.includes("coordination") && ctx.permissions.includes("coordinate");
        const participant = coordination
          ? [
              "inbox",
              "channel",
              "send",
              "acknowledge",
              "review",
              "depend",
              "checkReferences",
              "resolve",
              "compare",
              "resume",
            ]
          : [];
        if (coordination && ctx.permissions.includes("publish"))
          participant.push("previewImpact", "reportChange", "propose");
        result = {
          features: ctx.policy.features,
          permissions: ctx.permissions,
          audience: ctx.audience,
          operations: [...(archive?.allowed(ctx) ?? []), ...participant],
          captureClasses:
            ctx.permissions.includes("capture") && ctx.policy.features.includes("capture") ? ctx.classes : [],
          coverage: ctx.producer === "native-hook" ? "observed callbacks only" : "admitted observations only",
          automaticContext: false,
          host: ctx.host,
          maxPage: 50,
          maxBytes: 65536,
        };
      } else if (registryOps.includes(op) || op === "watch") {
        result = coordination(db, home, ctx, request);
      } else {
        check(archive, "UNSUPPORTED");
        result = archive.call(home, db, ctx, request);
      }
      check(ctx.expires > clock() && (!result.validUntil || result.validUntil > clock()), "STALE_VIEW");
      return { ...result, schema: request.schema, requestId };
    });
  } finally {
    db.close();
  }
}

export async function listen(home, { archive, clock = Date.now } = {}) {
  const db = openAuthority(home);
  const policy = JSON.parse(get(db, "SELECT policy FROM control").policy);
  db.close();
  const path = join(home, "broker.sock");
  check(Buffer.byteLength(path) <= 100, "INVALID_ROOT");
  const owner = join(home, "broker.pid");
  if (existsSync(owner)) {
    const pid = Number(readFileSync(owner, "utf8"));
    check(Number.isSafeInteger(pid) && pid > 1, "UNAVAILABLE");
    try {
      process.kill(pid, 0);
      throw new Fault("BUSY");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    if (existsSync(path)) {
      check(lstatSync(path).isSocket(), "UNAVAILABLE");
      unlinkSync(path);
    }
    unlinkSync(owner);
  }
  writeFileSync(owner, String(process.pid), { mode: 0o600, flag: "wx" });
  const watches = new Map();
  const clients = new Set();
  function deliver(socket, request, initial = false) {
    try {
      const result = handle(home, request, clock, archive);
      if (request.op === "watch") {
        watches.set(socket, request);
        if (initial || result.items.length) socket.write(JSON.stringify(result) + "\n");
        socket.setTimeout(0);
      } else socket.end(JSON.stringify(result) + "\n");
    } catch (e) {
      watches.delete(socket);
      socket.end(
        JSON.stringify({
          error: e instanceof QueryFault ? e.code : e instanceof Fault ? e.message : "UNAVAILABLE",
          stopReason: e instanceof QueryFault ? e.stopReason : undefined,
          schema: "uc.memory/1",
          requestId: request.requestId,
        }) + "\n",
      );
    }
  }
  function wake() {
    for (const [socket, request] of watches)
      if (!socket.destroyed && !socket.writableNeedDrain) deliver(socket, request);
  }
  const server = createServer((socket) => {
    let buffer = "";
    let complete = false;
    clients.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      watches.delete(socket);
      clients.delete(socket);
    });
    socket.on("data", (part) => {
      if (complete || buffer.length + part.length > 16 * 1024 * 1024) return socket.destroy();
      buffer += part;
      if (!buffer.includes("\n")) return;
      complete = true;
      try {
        const request = decode(buffer);
        deliver(socket, request, true);
        if (registryOps.includes(request.op) && !registryReads.includes(request.op)) wake();
      } catch {
        socket.destroy();
      }
    });
  });
  server.maxConnections = 64;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  chmodSync(path, 0o600);
  const timer = setInterval(wake, Math.max(50, Math.min(1000, policy.intervalMs ?? 1000)));
  const poll =
    policy.pollMs &&
    setInterval(() => {
      try {
        const result = pollSources(home, clock());
        if (result.changed) wake();
        if (result.unavailable) process.stderr.write("Project source check unavailable.\n");
      } catch {
        process.stderr.write("Project source check unavailable.\n");
      }
    }, policy.pollMs);
  return async () => {
    clearInterval(timer);
    clearInterval(poll);
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    unlinkSync(owner);
  };
}
