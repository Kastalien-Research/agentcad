// Direct domain exercise of the existing celld reducer. It deliberately
// omits a network service and models one lost reply after durable append.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCommand, createTestCell } from "../dist/celld/__tests__/helpers.js";
import { query } from "../dist/celld/domain/queries.js";
import { HUB_SDK_METHODS } from "../dist/code-mode/hub-sdk-methods.js";
import { enableProject } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";
import { relay } from "./memory-hub.mjs";

test("relay recovers a lost post and does not acknowledge the real impact on a message reply", async t => {
  const temp=realpathSync(mkdtempSync(join(tmpdir(),"uc-relay-")));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  process.env.UNICOMPLEX_STATE_DIR=join(temp,"state");
  const cwd=join(temp,"client");
  mkdirSync(cwd);
  execFileSync("git",["init","-q",cwd]);
  enableProject(cwd);
  const {admin}=invoke(cwd,undefined,{reminders:{intervalMs:30000,windowMs:120000}},true);
  const op=token=>(name,params={})=>invoke(cwd,token,request(name,params));
  const owner=op(admin);
  const expires=Date.now()+86400000;
  function actor(name) {
    const {sid}=owner("bind",{actor:name,host:"service",session:name,expires}).receipt;
    const key=owner("grant",{sid,roles:["review","relay","operator"],destination:"local",expires}).receipt;
    owner("bindHub",{actor:name,agent:"agent-"+name,workspace:"ws-1",teamRun:"team"});
    return op(key.credentialFile);
  }
  const A=actor("a"),B=actor("b");
  const cell=createTestCell();
  const run=(operation,actorId,payload,commandId)=>cell.accept(buildCommand({
    operation,actorId,payload,commandId,context:{teamRunId:"team"},
  })).result;
  run("create_workspace","agent-a",{name:"demo",description:"demo"});
  run("join_workspace","agent-b",{});
  const task=run("create_problem","agent-a",{title:"invoice",description:"fixture"}).problem.id;
  run("claim_problem","agent-b",{problemId:task});
  run("declare_work_intent","agent-b",{problemId:task,writeScopes:["invoice/"],
    contractRefs:["currency"],leaseUntil:"2099-01-01T00:00:00Z"});
  A("assign",{task,generation:0,owner:"b",modules:["invoice"],families:["currency"],lease:expires});
  const contact=A("change",{family:"currency",summary:"Convert units",opening:"Confirm c2",scopes:["pricing"]})
    .receipt.contacts[0];
  let first=true;
  async function hub(method,{agentId,workspaceId,command,...args}) {
    assert.equal(workspaceId,"ws-1");
    const operation=HUB_SDK_METHODS[method];
    if (command) {
      const result=run(operation,agentId,args,command.id);
      if (first && method==="postMessage") {
        first=false;
        throw Error("simulated lost response");
      }
      return {...result,coordination:{backend:"celld"}};
    }
    const result=query(cell.state(),operation,agentId,args);
    if (!result.ok) throw Error(result.rejection.message);
    return result.result;
  }
  await assert.rejects(relay(hub,A),/lost response/);
  const recovered=await relay(hub,A);
  assert.equal(recovered.length,1);
  assert.equal(cell.state().channels[task].length,1);
  const [impact]=Object.values(cell.state().impacts);
  assert.equal(impact.targetProblemId,task);
  B("reply",{request:contact.request,body:"Seen"});
  await relay(hub,B);
  assert.equal((await relay(hub,A)).length,0);
  const history=cell.state().channels[task];
  assert.deepEqual(history.map(x=>x.agentId),["agent-a","agent-b"]);
  assert.deepEqual(history.map(x=>JSON.parse(x.content).request),[contact.request,contact.request]);
  assert.equal(cell.state().impacts[impact.impactId].status,"pending");
  assert.equal(A("channel",{exchange:contact.exchange}).items[1].hub,history[1].id);
});
