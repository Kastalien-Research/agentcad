#!/usr/bin/env node
// An opt-in, single-session stdio launcher. Build Unicomplex before use.
// Shared HTTP servers have no implicit ambient memory capability.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../dist/server-factory.js";
import { call, credential } from "../plugins/unicomplex-impact/memory-client.mjs";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const grant = credential(process.argv[2]);
function verify() {
  if (projectLocation(process.cwd()).worktree !== grant.worktree) throw new Error("UNAUTHENTICATED");
}
verify();
const { operations } = await call(grant, "capabilities");
const server = await createMcpServer({
  config: { disableThoughtLogging: true },
  memoryBinding: {
    operations,
    call(method, params, key) {
      verify();
      return call(grant, method, params, key);
    },
  },
});
await server.connect(new StdioServerTransport());
