import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);

export async function bindCodex({ appServer, threadId }, trace) {
  if (!threadId || !appServer) throw new Error("Codex needs the owning appServer and exact threadId");
  const socket = new WebSocket(appServer);
  const pending = new Map();
  let next = 0;
  const close = () => socket.close();
  socket.addEventListener("close", () => {
    for (const request of pending.values()) request.reject(new Error("Codex app-server disconnected"));
    pending.clear();
  });
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  async function call(method, params) {
    const id = ++next;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out calling ${method}`)), 10_000);
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  const read = async () => (await call("thread/read", { threadId, includeTurns: true })).thread;
  async function waitForTurn(select, description) {
    const deadline = Date.now() + 240_000;
    do {
      const thread = await read();
      if (thread.id !== threadId || thread.status.type === "notLoaded") throw new Error("The bound thread is no longer loaded");
      const result = select(thread);
      if (result) return result;
      await delay(250);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
  }
  const idle = () => waitForTurn(thread => {
    const latest = thread.turns.at(-1);
    return thread.status.type === "idle" && latest?.status === "completed" ? latest.id : undefined;
  }, "the previous Codex turn to complete");
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Codex app-server connection timed out")), 10_000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Codex app-server connection failed")); }, { once: true });
    });
    await call("initialize", { clientInfo: { name: "agentcad-ide", version: "1" }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized" }));
    let cursor;
    do {
      const result = await call("thread/loaded/list", cursor ? { cursor } : {});
      if (result.data.includes(threadId)) break;
      cursor = result.nextCursor;
      if (!cursor) throw new Error("This app-server does not own the loaded demo thread");
    } while (cursor);
    trace("thread-bound", { threadId, previousTurnId: await idle() });
    return {
      close,
      async deliver(notice, eventId) {
        const previousTurnId = await idle();
        trace("previous-turn-ended", { eventId, threadId, previousTurnId });
        await exec(process.env.CODEX_BIN || "codex", ["queue", "--remote", appServer, "--thread", threadId, "--message", notice], { timeout: 30_000 });
        trace("queued", { eventId, threadId });
        const turn = await waitForTurn(thread => thread.turns.find(candidate => candidate.id !== previousTurnId &&
          candidate.items.some(item => item.type === "userMessage" && item.content.some(part => part.type === "text" && part.text === notice))),
          "the queued impact in a new turn");
        trace("recipient-turn", { eventId, threadId, turnId: turn.id });
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
