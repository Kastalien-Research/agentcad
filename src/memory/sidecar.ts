import { createConnection, createServer, type Socket } from "node:net";
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { agentOperations, type MemoryPort } from "../code-mode/memory.js";
import { authenticate, enabled, openAuthority, permit } from "./authority.js";
import { execute, type Answer } from "./broker.js";
import { atomic, decode, expect, Fault, faultReply, parse, request, schema, uid } from "./kernel.js";
import { dispatch, type Ping } from "./messages.js";

const envelope = z.object({ token: z.string().length(43), call: request }).strict();
const maximum = 12 * 1024 * 1024;
const pathFor = (home: string) => join(home, "v1.sock");
function send(socket: Socket, value: unknown) {
  if (!socket.writable || socket.writableLength > 524288) return false;
  socket.write(JSON.stringify(value) + "\n");
  return true;
}
function consume(socket: Socket, receive: (value: unknown) => void) {
  let data = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    data += chunk;
    if (Buffer.byteLength(data) > maximum) {
      socket.destroy();
      return;
    }
    try {
      let split = data.indexOf("\n");
      while (split !== -1) {
        const text = data.slice(0, split);
        data = data.slice(split + 1);
        receive(decode(text));
        split = data.indexOf("\n");
      }
    } catch {
      send(socket, { error: "INVALID" });
      socket.end();
    }
  });
}
export function serve(home: string) {
  openAuthority(home).close();
  const socketPath = pathFor(home);
  expect(!existsSync(socketPath), "BUSY");
  const connected = new Map<Socket, string>();
  const sockets = new Set<Socket>();
  function pump() {
    for (const [socket, token] of connected) {
      try {
        const db = openAuthority(home);
        try {
          atomic(db, () => {
            const ctx = authenticate(db, home, token, Date.now());
            expect(enabled(ctx, "coordination"), "UNSUPPORTED");
            permit(ctx, "coordinate");
            dispatch(ctx, (ping) => send(socket, { ping }));
          });
        } finally {
          db.close();
        }
      } catch {
        send(socket, { error: "UNAVAILABLE" });
        socket.end();
        connected.delete(socket);
      }
    }
  }
  const server = createServer((socket) => {
    socket.setTimeout(30000, () => socket.destroy());
    sockets.add(socket);
    let negotiated = false;
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      connected.delete(socket);
      sockets.delete(socket);
    });
    consume(socket, (input) => {
      try {
        const { token, call } = parse(envelope, input);
        if (call.op === "subscribe") {
          expect(connected.size < 32, "BUSY");
          const caps = execute(home, token, { ...call, op: "capabilities" });
          expect((caps.items[0] as { operations: string[] }).operations.includes("inbox"), "UNSUPPORTED");
          connected.set(socket, token);
          socket.setTimeout(0);
          send(socket, { subscribed: true });
          pump();
          return;
        }
        if (!negotiated) {
          expect(call.op === "capabilities", "UNSUPPORTED");
          negotiated = true;
        }
        const result = execute(home, token, call);
        send(socket, result);
        if (connected.size) pump();
      } catch (e) {
        send(socket, faultReply(e));
      }
    });
  });
  server.maxConnections = 64;
  const timer = setInterval(pump, 100);
  timer.unref();
  server.once("close", () => clearInterval(timer));
  server.listen(socketPath, () => chmodSync(socketPath, 0o600));
  return {
    server,
    close() {
      clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

function dial(home: string) {
  const path = pathFor(home);
  const stat = lstatSync(path);
  expect(stat.isSocket() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), "UNAUTHENTICATED");
  return createConnection(path);
}
// Owner-only recovery after a killed listener. Refuse live services, files
// and changed inodes. Never infer staleness from the age of a socket.
export async function recoverSocket(home: string) {
  const db = openAuthority(home);
  try {
    const path = pathFor(home);
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before) return false;
    const refused = await new Promise<boolean>((resolve) => {
      const socket = dial(home);
      socket.once("error", (err) => resolve((err as NodeJS.ErrnoException).code === "ECONNREFUSED"));
      const live = () => {
        socket.destroy();
        resolve(false);
      };
      socket.setTimeout(1000, live);
      socket.once("connect", live);
    });
    expect(refused, "BUSY");
    return atomic(db, () => {
      const current = lstatSync(path, { bigint: true });
      expect(current.isSocket() && current.dev === before.dev && current.ino === before.ino, "BUSY");
      unlinkSync(path);
      return true;
    });
  } finally {
    db.close();
  }
}
export function listen(home: string, token: string, onPing: (p: Ping) => void) {
  const socket = dial(home);
  consume(socket, (input) => {
    const result = input as { ping?: Ping; error?: string };
    if (result.error) socket.destroy(new Fault(result.error));
    if (result.ping) onPing(result.ping);
  });
  send(socket, { token, call: { schema, requestId: uid(), op: "subscribe", params: {} } });
  return socket;
}
export function rpc(
  home: string,
  token: string,
  op: string,
  params: Record<string, unknown>,
  requestId = uid(),
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = dial(home);
    const failed = () => {
      socket.destroy();
      reject(new Fault("UNAVAILABLE"));
    };
    socket.setTimeout(5000, failed);
    socket.once("error", failed);
    socket.once("close", () => reject(new Fault("UNAVAILABLE")));
    consume(socket, (input) => {
      const response = input as Answer & { error?: string; reason?: unknown };
      if (response.error) {
        reject(new Fault(response.error, response.reason));
        socket.destroy();
        return;
      }
      if (response.requestId !== requestId) {
        send(socket, { token, call: { schema, requestId, op, params } });
        return;
      }
      resolve(response);
      socket.destroy();
    });
    send(socket, {
      token,
      call: { schema, requestId: op === "capabilities" ? requestId : uid(), op: "capabilities", params: {} },
    });
  });
}
export async function connectMemory(home: string, token: string): Promise<MemoryPort> {
  const response = await rpc(home, token, "capabilities", {});
  const caps = response.items[0] as { operations: string[]; roles: string[]; destination: string };
  // Never expose an administration or capture credential to Code Mode.
  expect(
    caps.destination === "model" && caps.roles.every((r) => ["read", "report", "coordinate"].includes(r)),
    "UNAUTHENTICATED",
  );
  const operations = agentOperations(caps.operations);
  return {
    operations,
    async request(op, params, requestId) {
      expect(operations.includes(op), "UNSUPPORTED");
      return rpc(home, token, op, params, requestId);
    },
  };
}
