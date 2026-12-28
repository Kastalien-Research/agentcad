#!/usr/bin/env node
// Owner-operated launcher. Only this entrypoint accepts filesystem paths.
// A connected agent receives a capability and a scoped RPC surface.
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { authenticate, issue, initAuthority, openAuthority, revoke } from "../src/memory/authority.ts";
import { importPage, relay } from "../src/memory/hub.ts";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { DatabaseSync } from "node:sqlite";
import { execute } from "../src/memory/broker.ts";
import { Fault, decode, expect, schema, uid } from "../src/memory/kernel.ts";
import { observe } from "../src/memory/observer.ts";
import { connectMemory, listen, recoverSocket, rpc, serve } from "../src/memory/sidecar.ts";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const [op, base, arg, method, nonce] = process.argv.slice(2);
const home = base && resolve(base);
const input = () => decode(readFileSync(0, "utf8"));
const print = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const token = () => {
  const key = lstatSync(arg);
  expect(key.isFile() && key.uid === process.getuid() && !(key.mode & 0o077), "UNAUTHENTICATED");
  return readFileSync(arg, "utf8").trim();
};
try {
  if (op === "--help" || !op) {
    process.stdout.write(`pnpm memory init HOME TREE [--bind-wiki]    < policy.json
pnpm memory grant HOME HOME/key            < grant.json
pnpm memory revoke HOME grant-id
pnpm memory call|rpc HOME KEY OP [nonce]   < params.json
pnpm memory observe HOME KEY               < callback.json
pnpm memory serve|recover HOME
pnpm memory listen|mcp|relay HOME KEY
pnpm memory import-page HOME KEY           < page.json
See docs/reference/project-memory.md for authorization, limits and disposable exercises.
`);
    process.exit(0);
  }
  if (!home) throw new Fault("INVALID");
  switch (op) {
    case "init": {
      const tree = realpathSync(arg);
      const project = projectLocation(tree);
      if (method === "--bind-wiki") expect(project.file && existsSync(project.file) && !project.previous);
      print(initAuthority(home, tree, input(), method === "--bind-wiki" ? project : undefined));
      break;
    }
    case "grant": {
      expect(!existsSync(arg) && resolve(arg).startsWith(home + sep));
      const auth = issue(home, input());
      writeFileSync(arg, auth.token + "\n", { flag: "wx", mode: 0o600 });
      print({ key: auth.key });
      break;
    }
    case "revoke":
      revoke(home, arg);
      print({ revoked: true });
      break;
    case "call":
      print(execute(home, token(), { schema, requestId: nonce ?? uid(), op: method, params: input() }));
      break;
    case "observe":
      observe(home, token(), input());
      break;
    case "recover":
      print({ retired: await recoverSocket(home) });
      break;
    case "serve": {
      const service = serve(home);
      service.server.once("listening", () => print({ listening: true }));
      process.once("SIGINT", () => service.close());
      process.once("SIGTERM", () => service.close());
      break;
    }
    case "rpc":
      print(await rpc(home, token(), method, input(), nonce));
      break;
    case "relay":
    case "import-page": {
      const credential = token();
      const db = openAuthority(home);
      let url;
      try {
        const ctx = authenticate(db, home, credential, Date.now());
        const p = projectLocation(ctx.access.tree);
        expect(p.id === ctx.project.project && p.file && ctx.access.workspace, "UNAUTHENTICATED");
        const enrollment = new DatabaseSync(p.file, { readOnly: true });
        try {
          const row = enrollment.prepare("SELECT * FROM project WHERE id=1").get();
          expect(row.workspace_id === ctx.access.workspace && row.run_id === p.id, "UNAUTHENTICATED");
          url = new URL(row.url);
          expect(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
        } finally {
          enrollment.close();
        }
      } finally {
        db.close();
      }
      const { hub } = connectHub(url.href);
      print(
        op === "relay" ? await relay(home, credential, hub) : await importPage(home, credential, hub, input()),
      );
      break;
    }
    case "listen":
      listen(home, token(), print).on("error", () => {
        print({ error: "UNAVAILABLE" });
        process.exitCode = 1;
      });
      break;
    case "mcp": {
      const memory = await connectMemory(home, token());
      const { createMcpServer } = await import("../src/server-factory.ts");
      const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
      const server = await createMcpServer({ memory });
      await server.connect(new StdioServerTransport());
      break;
    }
    default:
      throw new Fault("UNSUPPORTED");
  }
} catch (error) {
  const code = error instanceof Fault ? error.message : "UNAVAILABLE";
  if (op === "observe") {
    // Never emit a hook response or hold unrelated tools on an optional failure.
    process.stderr.write("Project history incomplete (" + code + ").\n");
  } else {
    print({ schema, error: code });
    process.exitCode = 1;
  }
}
