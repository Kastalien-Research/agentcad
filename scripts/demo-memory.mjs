// A fresh, unassigned worker and successor use separate keys, clients, checkouts
// and processes. No summaries, task handoff, model requests or external service.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "uc-memory-")));
const A = join(base, "source");
const B = join(base, "successor");
process.env.UNICOMPLEX_STATE_DIR = join(base, "isolated");
const script = join(import.meta.dirname, "memory.mjs");
let keep = false;

function call(project, key, op, params, error) {
  const r = spawnSync(process.execPath, [script, "call", project], {
    env: { PATH: process.env.PATH, UNICOMPLEX_STATE_DIR: process.env.UNICOMPLEX_STATE_DIR, UC_MEMORY_KEY: key },
    encoding: "utf8", input: JSON.stringify(request(op, params)),
  });
  const response = JSON.parse(r.stdout);
  assert.equal(response.error, error, op + " " + JSON.stringify(response));
  return response.receipt ?? response.items;
}

try {
  mkdirSync(join(A, ".claude"), {recursive:true});
  writeFileSync(join(A, ".claude/decision-wiki.json"),
    JSON.stringify({version:1,modules:{invoice:{globs:["billing/**"]},shared:{globs:["**/*.ts"]}}}));
  const git = (...args) => execFileSync("git", ["-C", A, "-c", "core.hooksPath=/dev/null", "-c",
    "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {stdio:"pipe"});
  git("init","-q");
  git("commit","--allow-empty","-qm","Baseline");
  git("worktree","add","--detach",B);
  enableProject(A);
  const features = ["capture", "read", "team", "publish", "bodies", "sql"];
  const {admin} = invoke(A, undefined, {features}, true);
  const kinds = ["start","test_result","proposal","dispatch","timeout","observation","unknown","gap","end","result"];
  const classes = {kinds, text:["test_result","observation","unknown"]};
  const vault = {retentionMs: 90 * 86400000, quota: 1<<20, classes};
  call(A,admin,"createVault",{name:"project",...vault});
  call(A,admin,"createVault",{name:"personal",owner:"worker",...vault,
    standing:{destination:"project",kinds:kinds.filter(k=>k !== "observation" && k !== "unknown")}});
  const expires = Date.now() + 86400000;
  const reverse = process.argv.includes("--reverse");
  const host = reverse ? "claude" : "codex";
  function bind(project,actor,host,roles,audience,destination="local") {
    const {sid} = call(project,admin,"bind",{actor,host,session:"unassigned",expires,scope:{run:"currency.c2"}});
    return call(project,admin,"grant",{sid,roles,expires,destination,audience}).credentialFile;
  }
  const worker = bind(A,"worker",host,["capture","witness","owner","read"],"personal");
  const successor = bind(B,"successor",reverse ? "codex" : "claude",["read"],"project");
  function capture(kind, native, details={}) {
    return call(A,worker,"capture",{kind,native,turn:"check",...details});
  }
  for (const [event,extra] of [
    ["SessionStart", {}],
    ["PreToolUse", {tool_use_id:"native-attempt", tool_name:"Bash",turn_id:"native"}],
    ["PostToolUse", {tool_use_id:"native-attempt", tool_name:"Bash",turn_id:"native",tool_response:"OMITTED"}],
  ]) {
    const outcome = spawnSync(process.execPath,[join(import.meta.dirname,"memory-observer.mjs"),host,A],{
      input: JSON.stringify({cwd:A,session_id:"unassigned",hook_event_name:event,...extra}),
      env:{PATH:process.env.PATH, UNICOMPLEX_STATE_DIR:process.env.UNICOMPLEX_STATE_DIR, UC_OBSERVER_KEY:worker},
      encoding:"utf8",
    });
    assert.equal(outcome.stderr, "");
    assert.equal(outcome.status,0);
  }
  const payload = value => ({encoding:"text",value});
  for (const [i,result] of ["failed","failed","passed"].entries()) {
    const action = "attempt" + i;
    capture("proposal",action,{action,targets:["billing/import.ts"],grounding:{status:"cited",sources:[
      {resource:"currency/units",revision:"c2",property:"integer minor units",target:"billing/import.ts"}
    ]}});
    capture("dispatch",action+".send",{action});
    // Instrument an actual read-only measurement in another process.
    const observation = spawnSync(process.execPath,["-e","process.exit(Number(process.argv[1]) === 1250 ? 0 : 1)",
      ["12.5","125000","1250"][i]]);
    assert.equal(observation.status, result==="passed"?0:1);
    capture("test_result",action+".out",{action,result,payload:payload(
      "invoice conversion "+result+" amount "+["12.5","125000","1250"][i]+" currency c2")});
  }
  capture("gap","lost",{reason:"interrupted"});
  call(A,worker,"denySource",{native:"retired"});
  // Private data is from a different approved event class.
  const privateEvent = call(A,worker,"capture",{kind:"unknown",native:"private",payload:payload("private invoice")});
  assert.equal(call(A,worker,"read",{ref:privateEvent.ref,encoding:"text"})[0].data,"private invoice");
  const read = (op, p={}) => call(B,successor,op,p);
  const sessions = read("sessions");
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].coverage,"partial");
  const hits = read("search",{terms:["invoice","conversion"]});
  assert.equal(hits.length,3);
  const turns = read("turns",{session:sessions[0].session_ref,verbatim:true});
  assert.equal(turns.flatMap(t=>t.members).length,12);
  assert.equal(read("query",{sql:"SELECT count(*) AS n FROM events"})[0].n,13);
  const rows = read("query",{sql:"SELECT e.kind, e.ref, a.result FROM events AS e JOIN actions AS a ON e.action_ref = a.action_ref WHERE e.kind = ? ORDER BY e.ordinal LIMIT 25",args:["test_result"]});
  assert.deepEqual(rows.map(r=>r.result),["failed","failed","passed"]);
  const exact = read("read",{ref:rows[2].ref,encoding:"text"});
  assert.equal(exact[0].data,"invoice conversion passed amount 1250 currency c2");
  call(B,successor,"read",{ref:privateEvent.ref},"UNAVAILABLE");
  call(B,successor,"query",{sql:"SELECT * FROM sqlite_master"},"QUERY_REJECTED");
  const links = read("sources",{resource:"currency/units"});
  assert.equal(links.length,6);
  assert.equal(read("sources",{module:links[0].module_ref}).length,3);
  const modelKey = bind(B,"model-reader","service",["read"],"project","model");
  const client = new Client({name:"isolated-recovery",version:"1"});
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[join(import.meta.dirname,"memory-server.mjs"),B],
      env:{PATH:process.env.PATH, UNICOMPLEX_STATE_DIR:process.env.UNICOMPLEX_STATE_DIR, UC_MEMORY_KEY:modelKey},
    }));
    assert((await client.listTools()).tools.some(t=>t.name==="memory_search"));
    const hit = await client.callTool({name:"memory_search",arguments:{terms:["invoice","passed"]}});
    assert.equal(hit.structuredContent.items[0].ref, rows[2].ref);
    const opened = await client.callTool({name:"memory_read",arguments:{ref:rows[2].ref,encoding:"text"}});
    assert.equal(opened.structuredContent.items[0].data,exact[0].data);
  } finally {
    await client.close();
  }
  const codeClient = new Client({name:"isolated-code-mode",version:"1"});
  try {
    await codeClient.connect(new StdioClientTransport({
      command:process.execPath,args:[join(import.meta.dirname,"memory-code-mode.mjs"),B],
      cwd:B,env:{PATH:process.env.PATH,HOME:base, UNICOMPLEX_STATE_DIR:process.env.UNICOMPLEX_STATE_DIR,
        UC_MEMORY_KEY:modelKey},
    }));
    const execute = async code => {
      const out = await codeClient.callTool({name:"thoughtbox_execute",arguments:{code:"async () => {" + code + "}"}});
      const decoded = JSON.parse(out.content[0].text);
      assert.equal(decoded.error,undefined);
      return decoded.result;
    };
    await execute("const hits=await tb.memory.search({terms:['invoice','passed']}); " +
      "return tb.vars.set('evidence',{ref:hits.items[0].ref,encoding:'text'});");
    const reopened = await execute("return tb.memory.read(await tb.vars.get('evidence'));");
    assert.equal(reopened.items[0].data,exact[0].data);
  } finally {
    await codeClient.close();
  }
  console.log(JSON.stringify({host,events:13,results:rows.map(r=>r.result),recovered:exact[0].data,
    coverage:sessions[0].coverage,modules:2,privateAccess:"denied"}));
  if (process.argv.includes("--keep")) {
    keep = true;
    console.log(JSON.stringify({fixture:base,project:B,producer:A,state:process.env.UNICOMPLEX_STATE_DIR,
      localReadKey:successor,modelReadKey:modelKey,adminKey:admin}));
  }
} finally {
  if (!keep) rmSync(base,{recursive:true,force:true});
}
