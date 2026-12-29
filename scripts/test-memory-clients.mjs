import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("a fresh reader can recover a result via the launcher with no handoff", () => {
  const run = execFileSync(process.execPath, ["scripts/memory-handoff.mjs"]);
  const observed = JSON.parse(run);
  assert.equal(observed.worktrees, 2);
  assert.equal(observed.handoff, false);
  assert.equal(observed.privateHits, 0);
  assert.deepEqual(observed.observations.map(e => e.result), ["failure", "failure", "success"]);
});

test("MCP and Code Mode use the same principal and independent storage, with no write to the global catalog", async t => {
  const temp = mkdtempSync(join(tmpdir(), "uc-ports-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const config = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "scripts/memory-trial.mjs", join(temp, "trial")]));
  for (const op of ["mcp", "code"]) {
    const client = new Client({ name: "local-integration", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dirname, "memory.mjs"), op, config.ticket],
      env: { PATH: process.env.PATH, HOME: temp, UC_MEMORY_SOURCE: "1", NODE_NO_WARNINGS: "1" }, cwd: config.cwd,
    });
    const execute = code => client.callTool({ name: "thoughtbox_execute", arguments: { code } });
    const params = { terms: ["invoice"], version: "tools-v1", arm: "full" };
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map(t => t.name);
      assert.ok(!tools.includes("memory_capture") && !tools.includes("memory_loadEdition"));
      if (op === "mcp") {
        assert.ok(tools.includes("memory_suggest"));
        const result = await client.callTool({ name: "memory_suggest", arguments: { params } });
        assert.deepEqual(result.structuredContent.items[0], config.treatment);
        const claims = (await client.listResources()).resources.find(r => r.name === "claims");
        const state = await client.readResource({ uri: claims.uri });
        assert.equal(JSON.parse(state.contents[0].text).items[0].ref, config.claim);
      } else {
        assert.ok(tools.includes("thoughtbox_execute"));
        const list = await execute("async()=> (await tb.memory.suggest(" + JSON.stringify(params) + ")).items[0].tools");
        assert.match(list.content[0].text, /check_legacy/);
        const set = await execute("async()=> tb.vars.set('citation'," + JSON.stringify(config.claim) + ")");
        assert.match(set.content[0].text, /citation/);
        const get = await execute("async()=> tb.vars.get('citation')");
        assert.ok(get.content[0].text.includes(config.claim));
        const denied = await execute("async()=> tb.vars.set('record',await tb.memory.sessions({}))");
        assert.match(denied.content[0].text, /INVALID/);
      }
    } finally { await client.close(); }
  }
});
