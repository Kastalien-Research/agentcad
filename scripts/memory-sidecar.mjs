// Explicit launcher. No automatic registration in either client or the Hub.
// Profiles are provisioned by a trusted owner, outside all project checkouts.
import "tsx/esm";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";

const { Desk, Refusal, requireThat, uuid } = await import("../src/memory/base.ts");
const { Archive } = await import("../src/memory/vault.ts");
const { Reader } = await import("../src/memory/reader.ts");
const { memoryPort, parseWire } = await import("../src/memory/port.ts");
const { Reviews } = await import("../src/memory/review.ts");
const { Registry } = await import("../src/memory/registry.ts");
const { HubBridge } = await import("../src/memory/hub.ts");

const [mode, path] = process.argv.slice(2);
const profile = lstatSync(path);
requireThat(profile.isFile() && (profile.mode & 0o077) === 0 && profile.uid === process.getuid(), "UNAUTHENTICATED");
const { home, token, view, hub: route } = parseWire(readFileSync(path, "utf8"));
const d = new Desk(home);
const archive = new Archive(d, (b, target) => openWiki(b.worktree)?.map(target));
const actor = d.auth(token, ["reader", "reporter", "publisher", "host", "executor", "verifier", "coordinator"]);
const reviews = new Reviews(d);
const registry = new Registry(d);
const api = new Reader(archive);
function location() {
  const p = projectLocation(actor.worktree);
  requireThat(
    p.root === d.config.root && p.id === d.config.project && p.worktree === actor.worktree,
    "UNAUTHENTICATED",
  );
  return p;
}
location();

async function dispatch(input) {
  location();
  if (mode === "agent") {
    requireThat(input.view === view && ["reader", "reporter"].includes(actor.role), "UNAVAILABLE");
    return api.call(token, input);
  }
  if (mode === "observe") {
    requireThat(
      input.schema === "uc.observation/1" && Object.keys(input).every((k) => ["schema", "events"].includes(k)),
    );
    return archive.append(token, view, input.events);
  }
  if (mode === "review") {
    const { op, requestId, args = [] } = input;
    requireThat(input.schema === "uc.review/1" && Array.isArray(args) && args.length <= 6);
    if (["inbox", "channel", "preview"].includes(op)) return reviews[op](token, ...args);
    if (["assign", "reference", "report", "abandon", "open", "reply", "question", "received", "settle"].includes(op)) {
      return reviews[op](token, requestId, ...args);
    }
    if (["inspect", "compare"].includes(op)) return registry[op](token, ...args);
    if (op === "previewImpact") return registry.previewImpact(token, args[0], args[1] === true ? requestId : undefined);
    if (
      [
        "create",
        "stageEdition",
        "publish",
        "withdraw",
        "testPair",
        "seal",
        "adopt",
        "restart",
        "attestConsumption",
        "verifyOutput",
        "commitAcceptance",
        "checkReferences",
        "track",
        "poll",
      ].includes(op)
    )
      return registry[op](token, requestId, ...args);
    if (route && ["hubRead", "hubReport", "hubFlush"].includes(op)) {
      const { url, ...config } = route;
      const bridge = new HubBridge(d, connectHub(url).hub, config);
      const method = { hubRead: "read", hubReport: "report", hubFlush: "flush" }[op];
      return bridge[method](token, ...args);
    }
  }
  throw new Refusal("UNSUPPORTED");
}

if (mode === "listen") {
  // Targeted NDJSON transport for the cooperating host. A successful pipe
  // write is a dispatch only. The client must supply any receipt.
  d.auth(token, ["host"], "coordination");
  let active = true;
  const stop = () => {
    active = false;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdout.on("error", stop);
  try {
    while (active) {
      location();
      await reviews.pump(token, async (p) => {
        if (!active) throw Error("disconnected");
        const wire = {
          schema: "uc.ping/1",
          id: p.id,
          exchange: p.exchangeId,
          request: p.message,
          channel: p.channel,
          interval: p.interval,
        };
        await new Promise((resolve, reject) =>
          process.stdout.write(JSON.stringify(wire) + "\n", (error) => (error ? reject(error) : resolve())),
        );
      });
      if (active) await delay(200);
    }
  } finally {
    d.close();
  }
} else if (mode === "mcp") {
  // Keep executor, publisher, importer and control credentials out of the model route.
  requireThat(actor.destination === "model" && ["reader", "reporter"].includes(actor.role), "UNAUTHENTICATED");
  requireThat(realpathSync(process.cwd()) === actor.worktree, "UNAUTHENTICATED");
  const { createMcpServer } = await import("../src/server-factory.ts");
  const port = memoryPort(api, token, view);
  const memory = {
    ...port,
    call: async (method, params) => {
      location();
      return port.call(method, params);
    },
  };
  const server = await createMcpServer({ memory, sessionId: uuid(), config: { disableThoughtLogging: true } });
  await server.connect(new StdioServerTransport());
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const result = await dispatch(parseWire(line));
        const json = JSON.stringify(result);
        requireThat(Buffer.byteLength(json) <= 512 * 1024, "LIMIT");
        process.stdout.write(json + "\n");
      } catch (e) {
        console.log(JSON.stringify({ error: e instanceof Refusal ? e.message : "INVALID" }));
      }
    }
  } finally {
    d.close();
  }
}
