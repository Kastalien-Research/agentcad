export async function requireLoadedThread(appServer, threadId) {
  if (!threadId || !appServer) throw new Error("Codex needs the owning appServer and exact threadId");
  const socket = new WebSocket(appServer);
  const pending = new Map();
  let next = 0;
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
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Codex app-server connection timed out")), 10_000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Codex app-server connection failed")); }, { once: true });
    });
    await call("initialize", { clientInfo: { name: "unicomplex-ide", version: "1" }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized" }));
    let cursor;
    do {
      const result = await call("thread/loaded/list", cursor ? { cursor } : {});
      if (result.data.includes(threadId)) return;
      cursor = result.nextCursor;
    } while (cursor);
    throw new Error("This app-server does not own the loaded Codex thread.");
  } finally {
    socket.close();
  }
}
