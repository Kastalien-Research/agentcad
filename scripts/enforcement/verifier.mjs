// Operator-only measuring process. The public API cannot bind a workspace,
// choose a reviewer, ask for a raw signature or invoke operator clearance.
import { chmodSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { clearAbandoned } from "./clear-abandoned.mjs";
import { observationReason } from "./observation-errors.mjs";
import { openAuthority } from "./authority.mjs";
import { decisions } from "./decide.mjs";
import { reviewIdentity } from "./review-session.mjs";

const [mode, dir] = process.argv.slice(2);
if (mode === "identity" && !dir) {
  const { host, root, clientUid, guestUid, verifierUid } = reviewIdentity();
  console.log({ host, root, clientUid, guestUid, verifierUid });
  process.exit(0);
}
if (mode !== "serve" || !dir || process.argv.length !== 4) {
  throw new Error("Usage: node --disable-sigusr1 scripts/enforcement/verifier.mjs serve /private/verifier-state");
}
process.umask(0o077);
const authority = await openAuthority(realpathSync(dir));
const { socket } = authority;
const service = decisions(authority);
let busy = false;
const server = createServer({ requestTimeout: 15000, headersTimeout: 5000 }, async (req, res) => {
  function reply(code, payload) {
    res.writeHead(code, { "Content-Type": "application/json", Connection: "close", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  }
  if (busy) return reply(409, { error: "An inspection is running. Retry after it finishes." });
  if (req.method !== "POST" || req.url !== "/v2" || req.headers["content-type"] !== "application/json" ||
      !/^[1-9][0-9]{0,7}$/.test(req.headers["content-length"]) ||
      Number(req.headers["content-length"]) > 12 * 1024 * 1024) return reply(400, { error: "Invalid request." });
  busy = true;
  try {
    const data = [];
    for await (const bytes of req) data.push(bytes);
    if (!req.complete) throw new Error("Incomplete request.");
    reply(200, await service.decide(JSON.parse(Buffer.concat(data).toString("utf8"))));
  } catch (error) {
    // Never echo subprocess stderr, packets or private paths to the caller.
    console.error("Inspection refused.", error.name, error.code ?? "");
    reply(422, { error: observationReason(error) ?? "Independent verifier refused the request. Check the assignment, base and verifier policy." });
  } finally { busy = false; }
});
server.maxConnections = 4;
server.listen(socket, () => {
  chmodSync(socket, 0o600);
  if (process.send) process.send({ ready: authority.publication });
  else console.log("Independent review profile ready.", authority.publication);
});
let prompt, stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => service.close());
  prompt?.close();
  authority.close();
  if (process.connected) process.disconnect();
}
authority.lost.then(stop);
if (process.send) process.once("disconnect", stop);
server.once("error", error => { stop(); console.error(error.message); process.exitCode = 1; });
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, stop);
if (process.stdin.isTTY && process.stdout.isTTY) {
  prompt = createInterface({ input: process.stdin, output: process.stdout });
  prompt.on("line", async line => {
    if (busy || !line) return;
    busy = true;
    try {
      if (line === "exit") {
        stop();
      } else if (line === "bind") {
        authority.bind();
        console.log("Confirmed workspace", authority.policy.workspaceId);
      } else if (/^(clear|withdraw) imp:\S+$/.test(line)) {
        const [action, impactId] = line.split(" ");
        await clearAbandoned(authority, impactId, prompt, action);
      }
    } catch (error) { console.error("Operator request held.", error.message); }
    finally { busy = false; }
  });
}
