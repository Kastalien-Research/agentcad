// Only the host resolves mandatory facts. A proposed contrast can improve
// measurement but cannot add facts, erase a clause or choose an executable.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { path } from "../workers/protocol.mjs";
import { readTree, revision } from "./files.mjs";

const contrast = z.object({
  id: z.string().regex(/^line-[1-9][0-9]*$/),
  method: z.enum(["git-utf8", "http-status"]),
  path: path.describe("Repository-relative file. For http-status use routes.json, never a URL."),
  positive: z.string().min(1).max(64000).describe("Exact source literal or three-digit HTTP status string only."),
  nearMiss: z.string().min(1).max(64000).describe("Plausible wrong literal of equal size or another three-digit HTTP status string."),
  weak: z.enum(["prefix", "response"]),
}).strict();
export const proposal = z.object({
  pin: z.string().uuid(),
  checks: contrast.array().min(1).max(100),
}).strict();

const statusCode = /^[2-5][0-9]{2}$/;
const routes = z.object({
  protocol: z.literal("uc.http/1"),
  routes: z.record(z.string().regex(/^(GET|POST|PUT|DELETE|PATCH) \/[A-Za-z0-9_/-]*$/),
    z.number().int().min(200).max(599)),
}).strict();
const unavailable = () => { throw new Error("Proposal does not cover the source or lacks a measurable contrast."); };

// A reviewed project can declare a response table consumed by this HTTP
// service. An arbitrary application is never assumed to implement this ABI.
function resolveStatus(cwd, base, source, span, item) {
  if (item.method !== "http-status" || item.path !== "routes.json" || item.weak !== "response") {
    throw new Error("HTTP checks require http-status, routes.json and weak response.");
  }
  if (!statusCode.test(item.positive) || !statusCode.test(item.nearMiss)) {
    throw new Error("Use three-digit status strings for positive and nearMiss. The host resolves the route from the source.");
  }
  const line = source.slice(...span);
  const explicit = /^(GET|POST|PUT|DELETE|PATCH) (\/[A-Za-z0-9_/-]*) returns (?:HTTP )?([2-5]\d{2})\.?$/.exec(line);
  const named = /^(?:a|an|the) ([a-z0-9]+(?: [a-z0-9]+){0,7}) returns (?:HTTP )?([2-5]\d{2})\.?$/i.exec(line);
  if (!explicit && !named) throw new Error("No independent HTTP observation for this requirement. Leave implementation held.");
  const route = explicit ? explicit[1] + " " + explicit[2] : "POST /" + named[1].toLowerCase().replaceAll(" ", "-");
  const expected = explicit ? explicit[3] : named[2];
  if (expected !== item.positive) throw new Error("Positive must match the HTTP status in the original request.");
  const table = routes.parse(JSON.parse(readTree(cwd, base, item.path)));
  if (!Object.hasOwn(table.routes, route)) throw new Error("The source route is missing from the committed response table.");
  return { id: item.id, span, method: item.method, path: item.path, destination: route,
    window: "HTTP response to one " + route, population: "one request to the committed uc.http/1 route",
    weak: "HTTP response received", expected: [route, Number(expected)], omit: 1,
    substitution: [route, Number(item.nearMiss)], negativeCode: "missing" };
}

export function resolveProposal(cwd, original, submitted) {
  if (!original?.source || submitted.length !== original.checks.length) unavailable();
  const base = revision(cwd);
  const checks = original.checks.map((c, i) => {
    const item = submitted[i];
    if (item.id !== c.id || item.positive === item.nearMiss) unavailable();
    if (!c.expected) return resolveStatus(cwd, base, original.source, c.span, item);
    if (c.method !== "git-utf8" || item.method !== c.method || item.path !== c.path || item.weak !== "prefix" ||
        c.expected.slice(1).join("") !== item.positive ||
        Buffer.byteLength(item.positive) !== Buffer.byteLength(item.nearMiss) ||
        [...item.nearMiss].length !== c.expected.length - 1 ||
        !item.nearMiss.startsWith(c.expected.slice(1, c.omit).join(""))) unavailable();
    return { ...c, substitution: [c.path, ...item.nearMiss] };
  });
  const scope = [...new Set(checks.map(c => c.path))];
  if (new Set(checks.map(c => c.destination)).size !== checks.length) unavailable();
  return { ...original, base, scope, checks, proposal: submitted };
}

// Issue a real loopback request to the same service for controls and
// candidates. Only strict data crosses the pipe. No project code, local
// environment variables, external URLs or candidate commands are loaded.
export function collectStatus(check, { stimulus, read }) {
  const route = check.destination;
  const text = stimulus ? JSON.stringify({ protocol: "uc.http/1", routes: stimulus.length === 1 ? {} : { [route]: stimulus[1] } })
    : read(check.path);
  const output = execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
    input: JSON.stringify({ route, table: routes.parse(JSON.parse(text)) }), timeout: 5000,
    stdio: ["pipe", "pipe", "pipe"], env: {}, encoding: "utf8",
  });
  const wire = JSON.parse(output);
  wire.tableSha256 = createHash("sha256").update(text).digest("hex");
  if (wire.method + " " + wire.path !== route || !["matched", "absent"].includes(wire.xRoute)) unavailable();
  return { actual: wire.xRoute === "matched" ? [route, wire.status] : [route], wire };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { table, route } = JSON.parse(readFileSync(0, "utf8"));
  const config = routes.parse(table);
  const server = createServer((req, res) => {
    const status = config.routes[req.method + " " + req.url];
    res.writeHead(status ?? 404, { "x-route": status === undefined ? "absent" : "matched" });
    res.end();
  });
  server.listen(0, "127.0.0.1", () => {
    const [method, path] = route.split(" ");
    request({ host: "127.0.0.1", port: server.address().port, method, path, agent: false }, response => {
      response.resume();
      response.once("end", () => {
        server.close();
        console.log(JSON.stringify({ method: response.req.method, path: response.req.path, httpVersion: response.httpVersion,
          status: response.statusCode, xRoute: response.headers["x-route"] }));
      });
    }).end();
  });
}
