import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Request } from "@modelcontextprotocol/sdk/types.js";
import { check, hash, requirePermission, resource, transact, uid, type Profile } from "./core.js";
import { inbox, signals } from "./exchange.js";
import { readRegistry, registryCall, saveRegistry } from "./registry.js";

type Dispatch = (body: string, target: { thread: string; channel: string; request: string }) => Promise<void>;

// An offer may be in flight while the recipient responds. Repeat transport
// attempts under the same ping ID. Deliberate reminders have new ping IDs.
export async function deliverOnce(profile: Profile, cwd: string, deliver: Dispatch) {
  const batch = transact(profile, cwd, s => {
    requirePermission(s, "coordinate");
    check(s.binding.destination === "service" && !s.binding.child, "UNSUPPORTED");
    const r = readRegistry(s);
    const due = signals(s, r);
    if (due.length) saveRegistry(s, r);
    return due;
  });
  for (const item of batch) {
    const request = transact(profile, cwd, s => {
      const r = readRegistry(s);
      const current = inbox(s, r).find(m => m.id === item.message);
      if (!current || s.now - current.at >= s.project.window) return;
      return { thread: s.binding.session, channel: current.channel, request: current.id };
    });
    if (!request) continue;
    let success = false;
    try {
      // Only fixed routing metadata goes into a host interruption. Retrieve
      // the untrusted message separately in the affected task's channel.
      await deliver(JSON.stringify({ event: "uc.review", review: item.review,
        request: item.message, ping: item.id, channel: item.channel, generation: item.generation }), request);
      success = true;
    } catch {
      // A transport failure advances no recipient acknowledgment.
    }
    transact(profile, cwd, s => {
      const r = readRegistry(s);
      const ping = r.pings.find(p => p.id === item.id);
      if (ping && ping.handed === item.handed) {
        if (success) ping.delivered = s.now;
        else ping.failed = s.now;
        saveRegistry(s, r);
      }
    });
  }
}

export async function listen(profile: Profile, cwd: string) {
  const host = transact(profile, cwd, s => s.binding.host);
  const lifetime = new AbortController();
  const run = async (send: Dispatch) => {
    while (!lifetime.signal.aborted) {
      await deliverOnce(profile, cwd, send);
      await pause(250);
    }
  };
  if (host === "codex") {
    const exec = promisify(execFile);
    return run(async (body, target) => {
      await exec(process.env.CODEX_BIN ?? "codex", ["queue", "--thread", target.thread, "--message", body],
        { timeout: 30000, maxBuffer: 16384 });
    });
  }
  check(host === "claude", "UNSUPPORTED");
  const server = new Server<Request, {
    method: "notifications/claude/channel"; params: { content: string; meta: Record<string, string> };
  }>({ name: "unicomplex-reviews", version: "1" }, {
    capabilities: { experimental: { "claude/channel": {} } },
    instructions: "An addressed request is waiting. Consult uc_inbox and reply with uc_send in its task channel. Never infer execution or approval from a notice.",
  });
  server.onclose = () => lifetime.abort();
  server.oninitialized = () => {
    void run((body, target) => server.notification({ method: "notifications/claude/channel",
      params: { content: body, meta: { event_type: "review", request_id: target.request } } }))
      .catch(() => server.close());
  };
  await server.connect(new StdioServerTransport());
}

// The operator selects one approved source file. Polls report only its
// observed digest to coordination. No publication, adoption or archive write.
export function pollSource(profile: Profile, cwd: string, family: string, path: string) {
  return transact(profile, cwd, s => {
    requirePermission(s, "attest");
    check(s.binding.destination === "service");
    const file = realpathSync(join(s.binding.tree, resource.parse(path)));
    check(file.startsWith(s.binding.tree + sep) && lstatSync(file).isFile() && lstatSync(file).size <= 8 * 1024 * 1024);
    const observed = hash(readFileSync(file));
    return registryCall(s, "observeSource", { family, observed }, uid());
  });
}
