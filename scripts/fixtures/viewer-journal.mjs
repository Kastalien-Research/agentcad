// Reproduce the compatibility issue between the large-record API and the
// live-workspace reader. Use only with trusted Unicomplex revisions. The
// transport returns the same synthetic 31 KB journal entry to every tree.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(process.argv[2]);
const { buildSync } = require("esbuild");
const dependencies = resolve(dirname(process.argv[2]), "../../node_modules");
async function load(file) {
  const bundle = buildSync({
    entryPoints: [resolve(file)], bundle: true, format: "esm", platform: "node", write: false,
    nodePaths: [dependencies], logLevel: "silent",
  });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
}

const { createRoutedHubHandler } = await load("src/celld/routed-handler.ts");
const { createHubApiSurface } = await load("src/http/hub-http.ts");
const workspaceId = "ws-one";
const content = "m".repeat(31_000);
const event = {
  workspaceId, sequence: 1, eventId: workspaceId + ":1", aggregateRevision: 1,
  occurredAt: "2026-12-28T00:00:00Z", type: "message_posted",
  data: { problemId: "cart", message: { content } },
};
const handler = createRoutedHubHandler({
  inner: {},
  transport: {
    query: async () => ({ outcome: "accepted", revision: 1 }),
    events: async () => ({ events: [event], count: 1 }),
  },
  registry: { get: async () => ({ workspaceId, status: "active", backend: "celld" }) },
});
let endpoint;
createHubApiSurface(handler, {}).mount({
  get() {},
  post(path, route) { if (path === "/hub/api") endpoint = route; },
});
async function read(extra = {}) {
  let result;
  const body = { operation: "read_workspace_events", agentId: "reader", workspaceId, after: 0, limit: 100, ...extra };
  await endpoint({ body }, {
    json(value) { result = JSON.parse(JSON.stringify(value)); },
    status(code) { throw new Error("Unexpected HTTP status " + code); },
  });
  return result;
}

// A checkout with the viewer must be able to append its first journal event.
// In a checkout without it, verify that this API can deliver all the bytes.
const page = await read();
const rows = [];
if (existsSync("frontend/public/model.mjs")) {
  const { appendPage } = await import(pathToFileURL(resolve("frontend/public/model.mjs")));
  try { appendPage(rows, page.events, workspaceId); }
  catch (error) { if (error.message !== "Incomplete journal") throw error; }
} else if (page.fragment) {
  let next = page;
  let json = "";
  while (next.fragment) {
    if (next.fragment.offset !== json.length || !next.fragment.json.length || json.length > 40_000) {
      throw new Error("Invalid fragment");
    }
    json += next.fragment.json;
    if (!next.next?.fragment) break;
    next = await read(next.next);
  }
  rows.push(JSON.parse(json));
} else {
  rows.push(...page.events);
}
console.log(rows.length === 1 && rows[0].data.message.content === content ? "pass" : "fail");
