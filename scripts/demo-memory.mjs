#!/usr/bin/env node
// Reproducible disposable producer -> restarted CLI -> separate MCP client.
// No transcripts, credentials, model calls, global changes or existing worktrees.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = join(import.meta.dirname, "../src/memory/cli.ts");
const args = ["--no-warnings", "--import", import.meta.resolve("tsx"), cli];
function invoke(command, params, ...paths) {
  return JSON.parse(
    execFileSync(process.execPath, [...args, command, ...paths], {
      cwd: import.meta.dirname,
      input: JSON.stringify(params),
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    })
  );
}
const envelope = (op, params = {}, audience = "private") => ({
  schema: "uc.memory/1",
  requestId: randomUUID(),
  op,
  params,
  audience,
});
const home = realpathSync(mkdtempSync(join(tmpdir(), "uc-history-")));
const project = join(home, "work");
const linked = join(home, "successor");
const data = join(home, "service");
const git = (...a) =>
  execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-C",
      project,
      ...a,
    ],
    { stdio: "pipe" }
  );
const classes = ["text", "structured"];
const standing = ["opened", "proposal", "dispatch", "failure", "result", "closed"];
const policy = {
  features: ["capture", "bodies", "share", "team", "sql"],
  admit: [...standing, "input"],
  classes,
  standing,
};
const session = { version: "observed-v1", tree: "fixture", sourceEpoch: "new", expires: Date.now() + 600000 };
const source = { resource: "invoice-guide", revision: "c3", property: "units", target: "src/api/invoice.js" };
async function demo() {
  mkdirSync(join(project, ".claude"), { recursive: true });
  mkdirSync(join(project, "src/api"), { recursive: true });
  writeFileSync(join(project, ".gitignore"), ".claude/\n");
  writeFileSync(
    join(project, ".claude/decision-wiki.json"),
    JSON.stringify({
      version: 1,
      modules: {
        importer: { globs: ["src/**"] },
        api: { globs: ["src/api/**"] },
      },
    })
  );
  writeFileSync(join(project, source.target), "export const units='decimal';\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "Fixture");
  git("worktree", "add", "--detach", linked);
  invoke("init", policy, data, project);
  const producer = invoke(
    "issue",
    {
      ...session,
      actor: "one",
      host: "claude",
      session: "unassigned",
      worktree: project,
      classes,
      standing,
      destination: "host",
      roles: ["capture", "executor", "erase"],
      audiences: ["private"],
    },
    data
  );
  const successor = invoke(
    "issue",
    {
      ...session,
      actor: "two",
      host: "codex",
      session: "new",
      worktree: linked,
      destination: "model",
      roles: ["read"],
      audiences: ["project"],
    },
    data
  );
  const capture = (event) => invoke("call", envelope("capture", event), producer.profile).receipt;
  capture({ kind: "opened", native: "start" });
  capture({ kind: "input", native: "restricted", body: { type: "text", value: "private redwood investigation" } });
  let first;
  for (const [i, expected] of ["cents", "mills", "decimal"].entries()) {
    const details = { turn: "turn" + i, action: "check" + i, call: "attempt" + i };
    capture({
      ...details,
      kind: "proposal",
      native: "proposal" + i,
      grounding: { status: "cited", sources: [source] },
      targets: [source.target],
    });
    capture({ ...details, kind: "dispatch", native: "dispatch" + i });
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {units} from "./src/api/invoice.js"; console.log("invoice expected", process.argv[1], "observed", units); process.exitCode=units===process.argv[1]?0:1;',
        expected,
      ],
      { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH } }
    );
    assert.equal(result.status, i === 2 ? 0 : 1);
    const observed = capture({
      ...details,
      kind: result.status ? "failure" : "result",
      native: "result" + i,
      body: { type: "text", value: result.stdout },
    });
    first ??= observed;
  }
  capture({ kind: "closed", native: "end" });
  const client = new Client({ name: "successor", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...args, "serve", successor.profile],
      cwd: linked,
      env: { PATH: process.env.PATH },
      stderr: "pipe",
    })
  );
  try {
    async function read(name, params = {}) {
      const result = await client.callTool({ name, arguments: { audience: "project", params } });
      if (result.isError) throw Error(result.content[0].text);
      return result.structuredContent.items;
    }
    const tools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes("query") && !tools.includes("capture"));
    const sessions = await read("sessions");
    assert.equal(sessions.length, 1);
    const hits = await read("search", { terms: ["invoice"] });
    assert.equal(hits.length, 3);
    assert.deepEqual(await read("search", { terms: ["redwood"] }), []);
    assert.equal((await read("turns", { session: sessions[0].session_ref })).length, 3);
    const counts = await read("query", {
      sql: "SELECT kind, count(*) AS n FROM events GROUP BY kind ORDER BY kind",
    });
    assert.equal(counts.find((r) => r.kind === "failure").n, 2);
    const citations = await read("sources", { resource: "invoice-guide" });
    assert.equal(citations.length, 6);
    const reverse = await read("sources", { module: citations[0].module_ref });
    assert.equal(reverse.length, 3);
    const failure = hits.find((h) => h.snippet.includes("expected cents"));
    assert.equal(failure.ref, first.publication);
    const exact = await read("read", { ref: failure.ref, encoding: "text" });
    assert.equal(exact[0].value, "invoice expected cents observed decimal\n");
    await assert.rejects(read("read", { ref: first.ref }), /UNAVAILABLE/);
    invoke("call", envelope("withdrawEvidence", { ref: first.ref }), producer.profile);
    await assert.rejects(read("read", { ref: failure.ref }), /UNAVAILABLE/);
    console.log(
      JSON.stringify(
        {
          source: "disposable executor and stdio MCP client",
          sessions: sessions.length,
          counts,
          found: hits.length,
          firstFailure: exact[0].value.trim(),
          moduleLinks: citations.length,
          privateVisible: false,
          withdrawnVisible: false,
        },
        null,
        2
      )
    );
  } finally {
    await client.close();
  }
}
try {
  await demo();
} finally {
  rmSync(home, { recursive: true, force: true });
}
