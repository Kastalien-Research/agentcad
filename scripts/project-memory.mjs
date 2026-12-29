#!/usr/bin/env node
// Administrative and cooperating-host launcher. All paths are explicit.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";
import {
  Fault,
  configure,
  fingerprint,
  initialize,
  issue,
  requireThat,
  revoke,
  transact,
} from "../src/memory/authority.ts";
import { decode } from "../src/memory/wire.ts";
import { capture, checkReceipt, publish, purge, withdraw } from "../src/memory/intake.ts";
import { request } from "../src/memory/service.ts";
import { channel, dispatch } from "../src/memory/channel.ts";
import { registry } from "../src/memory/registry.ts";
import { importJournal, mirror } from "../src/memory/hub.ts";
import { sample } from "../src/memory/sample.ts";

const [op, file, ...argv] = process.argv.slice(2);
const input = () => decode(readFileSync(0));
const usage =
  "init DIRECTORY PROJECT | grant OWNER | configure OWNER | revoke OWNER ID | capture CREDENTIAL | request CREDENTIAL | channel CREDENTIAL | registry CREDENTIAL | publish CREDENTIAL | withdraw CREDENTIAL | purge OWNER | watch CREDENTIAL | mirror CREDENTIAL URL | import CREDENTIAL URL | mcp CREDENTIAL | code-mode CREDENTIAL";
function location(cwd) {
  const { id, root, worktree, file, previous } = projectLocation(realpathSync(cwd));
  requireThat(id && file && existsSync(file) && !previous, "EXPLICIT_ENROLLMENT_REQUIRED");
  return { id, root, worktree };
}
function checkProject(project, path) {
  const current = location(path);
  requireThat(current.id === project.id && current.root === project.root, "UNAUTHENTICATED");
  return current.worktree;
}
async function run() {
  if (!file || op === "help") return { usage: usage + " | sample CREDENTIAL | receipt CREDENTIAL" };
  switch (op) {
    case "init":
      return initialize(resolve(file), location(argv[0]), input());
    case "configure":
      return configure(file, input());
    case "grant": {
      const grant = input();
      const tree = transact(file, "owner", (ctx) => checkProject(ctx.project, grant.tree));
      return issue(file, { ...grant, tree });
    }
    case "revoke":
      revoke(file, argv[0]);
      return { revoked: true };
    case "request":
      return request(file, input());
    case "capture": {
      const { key, event } = input();
      const tree = transact(file, "capture", (ctx) => checkProject(ctx.project, ctx.grant.tree));
      return capture(file, event, key, (paths) => {
        const wiki = openWiki(tree);
        return {
          mapping: fingerprint([tree, wiki?.list() ?? null]),
          targets: wiki ? wiki.resolve(paths) : paths.map((path) => ({ path, modules: [] })),
        };
      });
    }
    case "publish": {
      const { ref, key } = input();
      return publish(file, ref, key);
    }
    case "sample": {
      const { source, edition, key } = input();
      return sample(file, source, edition, key);
    }
    case "receipt": {
      const { audience, key } = input();
      return checkReceipt(file, key, audience);
    }
    case "withdraw": {
      const { native, kind } = input();
      return withdraw(file, native, kind);
    }
    case "purge": {
      const { audience, ref, actor } = input();
      return purge(file, audience, ref, actor);
    }
    case "channel":
    case "registry": {
      const { method, params, key } = input();
      if (op === "channel") requireThat(["assign", "post", "thread"].includes(method));
      return op === "channel" ? channel(file, method, params, key) : registry(file, method, params, key);
    }
    case "watch": {
      // A cooperating host consumes NDJSON, deduplicating immutable ping IDs.
      // The write is a dispatch only. Only an addressed reply stops reminders.
      do {
        const lag = transact(file, "watch", (ctx) => {
          dispatch(ctx, (wake) => {
            process.stdout.write(JSON.stringify(wake) + "\n");
            return "dispatched";
          });
          return Math.min(200, ctx.policy.intervalMs);
        });
        if (argv[0] === "once") return;
        await delay(lag);
      } while (true);
    }
    case "mirror":
    case "import": {
      const url = new URL(argv[0]);
      requireThat(
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
          url.protocol === "http:" &&
          !url.username &&
          !url.password &&
          url.pathname === "/mcp/modern",
      );
      const { hub } = connectHub(url.href);
      return op === "mirror" ? mirror(file, input().message, hub) : importJournal(file, input(), hub);
    }
    case "mcp":
    case "code-mode": {
      const { serve } = await import("../src/memory/stdio.ts");
      return serve(file, op);
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
}
try {
  const result = await run();
  if (result !== undefined) console.log(JSON.stringify(result));
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Fault ? error.message : "INVALID_OR_UNAVAILABLE" }));
  process.exitCode = 1;
}
