import { beforeEach, afterEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reduce, apply } from "../../celld/domain/reducer.js";
import { Owner, type Session } from "../authority.js";
import { type Data, random } from "../kernel.js";
import { invoke, protocol } from "../broker.js";
import { assign, linkWork, reconcileSource, tick } from "../contacts.js";
import { family } from "../registry.js";
import { bindHub, relay } from "../hub.js";

let a: Owner;
let tree: string;
let now: number;
let producer: Session;
let reader: Session;
let third: Session;
let auditor: Session;
const issue = (actor:string,role="agent",run?:string) => {
  const rights = role==="agent" ? ["contacts","registry","publish","seal"] : role==="verifier" ? ["verify"] : ["consume"];
  const token = a.issue({role,actor,tree,native:actor,host:"host",rights,expires:now+1000000,...(run?{run}:{})});
  return a.session(token,tree);
};
const call = (s:Session,op:string,params:Data={},requestId=random()) => invoke(s,{schema:protocol,op,params,requestId}).result;
const task = (problem:string,owner:string, prior=0, duration=600000) => assign(a,{problem,owner,prior,lease:now+duration,modules:["invoice","api"]});
const stage = (fam:string,edition:string,deps:Data[]=[]) => call(producer,"stageEdition",{
  family:fam,edition,deps,artifact:Buffer.from("edition "+edition).toString("base64"),
  detail:{suite:"units",media:"text/plain",format:1,behavior:"amounts for "+edition},
});
const pub = (family:string,edition:string,expected:number,more:Data={}) => call(producer,"publish",
  {family,edition,expected,change:"update"+family+expected,summary:"amount convention updated",...more});
const roots = {work:"import",snapshot:"tree",environment:"fixture",roots:[{family:"currency"}]};
function start(input:Data=roots,prior=0) {
  const plan=call(reader,"resolve",input);
  const sealed=call(reader,"seal",{...input,expected:plan.digest});
  const active=call(reader,"adopt",{run:sealed.run,prior});
  return {...sealed,...active};
}
function consume(run:string,attempt:number,edition:string) {
  const host = issue("B","host",run);
  const artifact = call(host,"loadEdition",{run,attempt,edition});
  return call(host,"attestConsumption",{run,attempt,edition,artifact:artifact.artifact,manifestDigest:artifact.manifestDigest});
}
beforeEach(()=>{
  now=1000;
  tree=realpathSync(mkdtempSync(join(tmpdir(),"uc-contacts-")));
  Owner.initialize(join(tree,"store"),"fixture",["registry","contacts"]);
  a = new Owner(join(tree,"store"),()=>now);
  producer=issue("A");
  reader=issue("B");
  third=issue("C");
  family(a,{family:"currency",owner:"A",suite:"units"});
  family(a,{family:"invoice",owner:"A",suite:"units"});
  task("import","B");
});
afterEach(()=>{a.close();rmSync(tree,{recursive:true,force:true})});

test("known and possible owners receive immediate independent requests. A publication is not blocked by silence",()=>{
  task("control","C");
  task("plausible","C");
  task("retained","B");
  task("self","A");
  stage("currency","c2");
  pub("currency","c2",0);
  linkWork(a,{problem:"import",source:"currency",basis:"contract",property:"unit",edition:"c2"});
  linkWork(a,{problem:"import",source:"currency",basis:"assumption",property:"unit"});
  linkWork(a,{problem:"control",source:"currency",basis:"assumption",property:"customer"});
  linkWork(a,{problem:"plausible",source:"currency",basis:"opened"});
  linkWork(a,{problem:"retained",source:"import",basis:"retained"});
  linkWork(a,{problem:"self",source:"currency",basis:"cited"});
  const args={family:"currency",properties:["unit"]};
  expect(call(producer,"previewImpact",args).targets).toHaveLength(4);
  stage("currency","c3");
  const result=pub("currency","c3",1,{properties:["unit"]});
  expect(result.targets.filter((r:Data)=>r.local)).toHaveLength(1);
  expect(result.targets.find((r:Data)=>r.problem==="plausible").dependency).toBe("possible");
  expect(result.targets.find((r:Data)=>r.problem==="import").reasons).toHaveLength(2);
  expect(call(third,"inbox")).toHaveLength(1);
  expect(call(reader,"inbox")).toHaveLength(2);
  const item=call(third,"inbox")[0];
  expect(item.author).toBe("workspace");
  const exchange=item.exchange_id;
  expect(call(producer,"channel",{exchange}).initiated).toBeNull();
  now+=4000;
  expect(call(producer,"followUp",{exchange,body:"Can you inspect units?"}).request).toBe(item.id);
  const channel=call(producer,"channel",{exchange});
  expect(channel.initiated-channel.created).toBe(4000);
  expect(channel.requests).toHaveLength(1);
  call(third,"reply",{exchange,request:item.id,body:"Customer only."});
  expect(call(producer,"channel",{exchange}).resolution).toBeNull();
  expect(call(third,"review",{exchange,generation:1,verdict:"not_applicable",evidence:"Customer only."}).verified).toBe(false);
  stage("currency","c4");
  expect(pub("currency","c4",2,{properties:["unit"]}).serial).toBe(3);
  expect(call(third,"inbox").filter((r:Data)=>r.status==="pending")).toHaveLength(1);
});

test("recover reminders across restart with failed dispatch, wrong recipient, one-way receipt, independent reverse question and timeout",()=>{
  const request={problem:"import",generation:1,modules:["invoice"],body:"Check c3"};
  const key=random();
  const posted=call(producer,"ask",request,key);
  expect(call(producer,"ask",request,key)).toEqual(posted);
  expect(()=>call(producer,"ask",{...request,body:"different"},key)).toThrow("KEY_REUSED");
  expect(()=>call(third,"channel",{exchange:posted.exchange})).toThrow("UNAVAILABLE");
  expect(()=>call(producer,"ack",{exchange:posted.exchange,request:posted.request})).toThrow("UNAVAILABLE");
  const pings:Data[]=[];
  const flush=()=>tick(a,p=>{pings.push(p);return "dispatched"});
  const failed=tick(a,()=>"failed");
  now+=1000;
  flush();
  expect(failed[0].id).toBe(pings[0].id);
  now+=29000;
  flush();
  const restarted=new Owner(a.root,()=>now);
  now+=30000;
  tick(restarted,p=>{pings.push(p);return "received"});
  restarted.close();
  expect(pings.map(p=>p.slot)).toEqual([0,1,2]);
  now+=5000;
  const answer=call(reader,"reply",{exchange:posted.exchange,request:posted.request,body:"Seen.",question:"Could we stay pinned?"});
  flush();
  expect(pings.at(-1)!.target).toBe("A");
  expect(pings.at(-1)!.request).toBe(answer.next.request);
  call(producer,"ack",{exchange:posted.exchange,request:answer.next.request});
  now+=30000;
  expect(flush()).toHaveLength(0);
  const silent=call(producer,"ask",request);
  now+=91000;
  expect(flush()).toHaveLength(1);
  now+=30000;
  expect(flush()).toEqual([]);
  expect(call(reader,"inbox").find((r:Data)=>r.id===silent.request).status).toBe("timed_out");
  call(reader,"ack",{exchange:silent.exchange,request:silent.request});
  expect(call(producer,"channel",{exchange:silent.exchange}).resolution).toBeNull();
});

test("a stale owner cannot close a successor review. Independent source history catches dropped events, repeats and holes",()=>{
  linkWork(a,{problem:"import",source:"handbook",basis:"opened"});
  const event=(serial:number)=>({source:"handbook",change:"reference"+serial,serial,summary:"check reference "+serial});
  const first=reconcileSource(a,"handbook","A",[event(1),event(2)],2);
  expect(first.checked).toBe(2);
  expect(reconcileSource(a,"handbook","A",[event(2)],2).results[0].duplicate).toBe(true);
  expect(()=>reconcileSource(a,"handbook","A",[event(3),event(5)],5)).toThrow("RESYNC");
  expect(call(reader,"inbox")).toHaveLength(2);
  const pending=call(reader,"inbox")[0];
  task("import","C",1);
  expect(call(reader,"inbox")).toHaveLength(0);
  expect(call(third,"inbox")).toHaveLength(2);
  expect(()=>call(reader,"ack",{exchange:pending.exchange_id,request:pending.id})).toThrow();
  expect(()=>call(third,"ack",{exchange:pending.exchange_id,request:pending.id})).toThrow();
});

test("reject racing heads and mixed closures. Loaded old pins outlive ordinary publication but never a withdrawal or incompatible adoption",()=>{
  stage("currency","c2"); pub("currency","c2",0);
  const first=start();
  consume(first.run,first.attempt,"c2");
  stage("invoice","i4",[{family:"currency",edition:"c2"}]);
  pub("invoice","i4",0);
  const next={...roots,parent:first.run};
  const old=call(reader,"resolve",next);
  stage("currency","c3");
  pub("currency","c3",1);
  expect(()=>pub("currency","c3",1)).toThrow("HEAD_MOVED");
  expect(()=>call(reader,"seal",{...next,expected:old.digest})).toThrow("HEAD_MOVED");
  expect(()=>call(reader,"resolve",{...next,roots:[{family:"invoice"},{family:"currency"}]})).toThrow("MIXED_PINS");
  const marked=call(reader,"checkReferences",{run:first.run});
  expect(marked.references[0]).toMatchObject({loaded:"c2",available:"c3",reviewed:1,lastChecked:2});
  const second=start(next,1);
  expect(second.recheck).toEqual(["currency"]);
  expect(()=>consume(first.run,1,"c2")).toThrow("FENCED");
  expect(call(reader,"checkReferences",{run:first.run}).digest).toBe(first.digest);
  const third=call(producer,"withdrawEdition",{family:"currency",edition:"c3",expected:2,change:"withdraw",summary:"Unsafe."});
  expect(third.withdrawn).toBe(true);
  expect(()=>consume(second.run,second.attempt,"c3")).toThrow("UNAVAILABLE");
});

test("acknowledgment and a forged verification never satisfy the conditional release boundary",()=>{
  stage("currency","c2"); pub("currency","c2",0);
  const first=start();
  const {run,attempt,digest}=first;
  auditor=issue("Verifier","verifier",run);
  const artifact=Buffer.from("correct output").toString("base64");
  const proof={run,attempt,manifestDigest:digest,artifact,suites:{units:"passed"},impactsClear:true,governance:"wiki-checked"};
  expect(()=>call(reader,"verifyOutput",proof)).toThrow("UNSUPPORTED");
  expect(()=>call(auditor,"verifyOutput",proof)).toThrow("UNVERIFIED");
  consume(run,attempt,"c2");
  const verified=call(auditor,"verifyOutput",proof);
  stage("currency","c3");
  const updated=pub("currency","c3",1);
  const {exchange,request}=updated.targets[0];
  call(reader,"ack",{exchange,request});
  expect(()=>call(reader,"commitAcceptance",{artifact,proof:verified.proof})).toThrow("FENCED");
  expect(()=>call(auditor,"verifyOutput",proof)).toThrow("REVIEW_PENDING");
  call(reader,"review",{exchange,generation:1,verdict:"not_applicable",evidence:"release still consumes c2"});
  const repeated=call(auditor,"verifyOutput",proof);
  expect(()=>call(reader,"commitAcceptance",{artifact:"AA==",proof:repeated.proof})).toThrow("FENCED");
  const accepted=call(reader,"commitAcceptance",{artifact,proof:repeated.proof});
  expect(accepted.contractEvidence.manifest).toBe(digest);
});

test("relay posts under distinct Hub identities and reads back both directions after a lost reply. The actual reducer keeps its impact pending",async()=>{
  let snapshot:any=null;
  let revision=0;
  const commit=(operation:string, actorId:string,payload:Data,commandId=random())=>{
    const output=reduce(snapshot,{workspaceId:"ws",operation,actorId,payload,commandId,issuedAt:new Date(now).toISOString(),context:{teamRunId:"trial"}},revision++);
    if (!output.ok) throw Error(output.rejection.code);
    expect(output.events.reduce(apply,snapshot)).toEqual(output.state);
    snapshot=output.state;
    return output.result;
  };
  commit("create_workspace","agentA",{name:"demo",description:"test"});
  commit("join_workspace","agentB",{});
  const problem=(commit("create_problem","agentB",{title:"invoice",description:"consumes external input"}).problem as Data).id;
  commit("claim_problem","agentB",{problemId:problem});
  commit("declare_work_intent","agentB",{problemId:problem,leaseUntil:new Date(now+60000).toISOString(),contractRefs:["currency"]});
  task(problem,"B");
  linkWork(a,{problem,source:"currency",basis:"opened"});
  bindHub(a,{workspace:"ws",teamRun:"trial",actors:{A:"agentA",B:"agentB"}});
  stage("currency","c2");
  const {exchange,request}=pub("currency","c2",0,{opening:"Can you check c2?"}).targets[0];
  let interrupted=true;
  const hub=async(method:string,p:Data)=>{
    if(method==="readChannel") return {messages:snapshot.channels[problem]??[]};
    if(method==="listProblems")return {problems:Object.values(snapshot.problems)};
    if(method==="listImpacts")return {impacts:Object.values(snapshot.impacts)};
    if(method==="recordWorkChange")return commit("record_work_change",p.agentId,p,p.command.id);
    const result=commit("post_message",p.agentId,p,p.command.id);
    if(interrupted){interrupted=false;throw Error("transport loss")}
    return result;
  };
  const failed=await relay(a,hub);
  expect(failed.pending).toHaveLength(1);
  expect((await relay(a,hub)).sent).toHaveLength(1);
  call(reader,"reply",{exchange,request,body:"We checked the control."});
  expect((await relay(a,hub)).sent).toHaveLength(1);
  expect(snapshot.channels[problem].map((m:Data)=>m.agentId)).toEqual(["agentA","agentB"]);
  expect(call(producer,"channel",{exchange}).posts.every((m:Data)=>m.readback===m.hub)).toBe(true);
  expect(Object.values(snapshot.impacts).map((m:any)=>m.status)).toEqual(["pending"]);
});

test("channel pages bind a fixed row frontier to the reader, exchange, limit and live assignment", () => {
  const open = () => call(producer, "ask", { problem: "import", generation: 1, modules: ["api"], body: "First question" });
  const { exchange, request } = open();
  const initial = call(reader, "channel", { exchange });
  expect(initial.next).toBeUndefined();
  expect(initial.requests[0].id).toBe(request);
  const other = open();
  for (let i = 1; i < 9; i++) {
    call(producer, "followUp", { exchange, body: "Question " + i, newQuestion: true });
  }
  tick(a, () => "dispatched");
  now += 30000;
  tick(a, () => "received");
  const all = call(reader, "channel", { exchange });
  expect([all.posts.length, all.requests.length, all.pings.length]).toEqual([9, 9, 18]);
  const first = call(reader, "channel", { exchange, limit: 2 });
  const cursor = first.next;
  expect(cursor).toBeTruthy();
  expect(() => call(producer, "channel", { exchange, cursor })).toThrow("STALE_VIEW");
  expect(() => call(third, "channel", { exchange, cursor })).toThrow("UNAVAILABLE");
  expect(() => call(reader, "channel", { exchange: other.exchange, cursor })).toThrow("STALE_VIEW");
  expect(() => call(reader, "channel", { exchange, cursor, limit: 3 })).toThrow("STALE_VIEW");
  expect(() => call(reader, "channel", { exchange, cursor: random() })).toThrow("STALE_VIEW");
  for (const limit of [0, 51, 2.5]) expect(() => call(reader, "channel", { exchange, limit })).toThrow("INVALID");
  call(producer, "followUp", { exchange, body: "Later arrival", newQuestion: true });
  const pages = [first];
  while (pages.at(-1)?.next) {
    expect(pages.length).toBeLessThan(24);
    const page = call(reader, "channel", { exchange, cursor: pages.at(-1).next });
    expect(page.posts.length + page.requests.length + page.pings.length).toBeLessThanOrEqual(2);
    pages.push(page);
  }
  for (const name of ["posts", "requests", "pings"]) expect(pages.flatMap(page => page[name])).toEqual(all[name]);
  expect(call(reader, "channel", { exchange }).posts.at(-1).content).toBe("Later arrival");
  expect(call(reader, "inbox").every((r: Data) => r.ack === null)).toBe(true);
  now += 60000;
  expect(() => call(reader, "channel", { exchange, cursor })).toThrow("STALE_VIEW");
  const fresh = call(reader, "channel", { exchange, limit: 1 }).next;
  task("import", "C", 1);
  expect(() => call(reader, "channel", { exchange, cursor: fresh })).toThrow("UNAVAILABLE");
  expect(() => call(third, "channel", { exchange, cursor: fresh })).toThrow("STALE_VIEW");
});

test("a fully escaped request with the maximum module list still has exact accessible content", () => {
  const modules = Array.from({ length: 64 }, (_, i) => String(i).padStart(128, "x"));
  assign(a, { problem: "volume", owner: "B", prior: 0, lease: now + 600000, modules });
  const body = "\u0001".repeat(2047) + "!";
  const { exchange, message } = call(producer, "ask", { problem: "volume", generation: 1, modules, body });
  const pages = [call(reader, "channel", { exchange })];
  while (pages.at(-1).next) {
    expect(pages.length).toBeLessThan(4);
    pages.push(call(reader, "channel", { exchange, cursor: pages.at(-1).next }));
  }
  expect(pages.every(page => Buffer.byteLength(JSON.stringify(page)) <= 20000)).toBe(true);
  expect(pages.flatMap(page => page.posts)).toMatchObject([{ id: message, content: body }]);
  expect(pages.flatMap(page => page.requests)).toMatchObject([{ bodyFromPost: message, modules: JSON.stringify(modules) }]);
  expect(pages.flatMap(page => page.pings)).toHaveLength(1);
});

test("many dependency reasons never crowd the messages out of the channel", () => {
  for (let i = 0; i < 125; i++) {
    linkWork(a, { problem: "import", source: "guide", property: "field-" + i + "-".repeat(120), basis: "opened" });
  }
  reconcileSource(a, "guide", "A", [{ source: "guide", change: "revision", serial: 1, summary: "Read the guide." }], 1);
  const [notice] = call(reader, "inbox");
  const exchange = notice.exchange_id;
  const pages = [call(reader, "channel", { exchange })];
  while (pages.at(-1).next) {
    expect(pages.length).toBeLessThan(10);
    pages.push(call(reader, "channel", { exchange, cursor: pages.at(-1).next }));
  }
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every(p => p.reasonsPaged && Buffer.byteLength(JSON.stringify(p)) <= 20000)).toBe(true);
  expect(pages.flatMap(p => p.posts)).toMatchObject([{ id: notice.message }]);
  const reasons = pages.flatMap(p => JSON.parse(p.reasons));
  expect(new Set(reasons.map(r => r.property)).size).toBe(125);
});
