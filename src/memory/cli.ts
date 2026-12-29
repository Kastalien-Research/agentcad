#!/usr/bin/env node
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { check, fault, parseWire, uid } from "./common.js";
import { atomic, binding, configure, grant, initialize, policy, revoke } from "./control.js";
import type { Login } from "./control.js";
import { call, handle, observe, protocol } from "./service.js";

function login(file: string) {
  const stat = lstatSync(file);
  check(stat.isFile() && (stat.mode & 0o077) === 0, "UNAUTHENTICATED");
  return z.object({ root: z.string(), token: z.string() }).parse(parseWire(readFileSync(file, "utf8")));
}
function save(file: string, value: Login) {
  writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
}
const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

async function main() {
  const [command, file, arg, extra] = process.argv.slice(2);
  const input = () => parseWire(readFileSync(0, "utf8") || "{}");
  if (command === "init") {
    const owner = initialize(arg, extra, policy.parse(input()));
    save(file, owner);
    print({ initialized: true });
    return;
  }
  const who = login(file);
  switch (command) {
    case "bind-review": {
      const entry = new URL("../../plugins/unicomplex-impact/project.mjs", import.meta.url).href;
      const project = (await import(entry)).projectLocation(arg);
      check(project.id && project.file && lstatSync(project.file).isFile(), "UNAVAILABLE");
      const pointer = atomic(who, (c) => {
        c.require("owner");
        c.feature("coordinate");
        check(c.meta.source === project.root && (!c.meta.marker || c.meta.marker === project.id), "FENCED");
        c.run("UPDATE config SET marker=?", project.id);
        return { root: c.root, authority: c.meta.authority };
      });
      writeFileSync(join(project.state, project.id, "review.json"), JSON.stringify(pointer), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      print({ bound: true });
      return;
    }
    case "grant": {
      const issued = grant(who, binding.parse(input()));
      save(arg, issued);
      print({ grant: issued.grant, session: issued.session });
      return;
    }
    case "revoke":
      revoke(who, arg);
      print({ revoked: true });
      return;
    case "configure":
      configure(who, policy.parse(input()));
      print({ updated: true });
      return;
    case "observe":
      observe(who, input(), arg);
      return;
    case "call": {
      const result = handle(who, { schema: protocol, requestId: extra ?? uid(), op: arg, params: input() });
      print(result);
      if ("error" in result) process.exitCode = 1;
      return;
    }
    case "watch": {
      while (!process.stdout.destroyed) {
        const signals = call(who, "dispatch") as { id: string }[];
        for (const signal of signals) print({ event: "review", signal });
        await delay(200);
      }
      return;
    }
    case "hub": {
      const api = await import("./hub.js");
      const hub = await api.connect(who);
      if (arg === "flush") print(await api.flushHub(who, hub));
      else if (arg === "impact") print(await api.inspectImpact(who, hub, extra));
      else if (arg === "disposition") print(await api.disposition(who, hub, input()));
      else if (arg === "import") print(await api.importPage(who, hub));
      else check(false);
      return;
    }
    case "mcp": {
      const { serveMemory } = await import("./port.js");
      await serveMemory(who);
      return;
    }
    case "serve": {
      let negotiated = false;
      for await (const line of createInterface({ input: process.stdin })) {
        try {
          const value = parseWire(line);
          check(negotiated || (value as { op?: string })?.op === "capabilities", "UNSUPPORTED");
          const result = handle(who, value, true);
          if (!("error" in result)) negotiated = true;
          print(result);
        } catch (error) {
          print({ schema: protocol, error: fault(error) });
        }
      }
      return;
    }
    default:
      check(false, "UNSUPPORTED");
  }
}
main().catch((error) => {
  // Sanitized diagnostics only. This optional observer never makes a gate decision.
  process.stderr.write(JSON.stringify({ error: fault(error) }) + "\n");
  if (process.argv[2] !== "observe") process.exitCode = 1;
});
