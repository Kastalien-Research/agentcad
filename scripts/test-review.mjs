import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, realpathSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { hook, openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const cli = join(import.meta.dirname,"../packages/decision-wiki/src/cli.ts");
const plugin = pathToFileURL(join(import.meta.dirname,"../plugins/unicomplex-impact/wiki.mjs")).href;
const entry = { statement:"Use cents.", rationale:"Multiply by 100.", reversal:"When units change.", modules:["invoice"] };
function setup(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(),"uc-wiki-")));
  process.env.UNICOMPLEX_STATE_DIR = join(temp,"state");
  const cwd = join(temp,"client");
  mkdirSync(join(cwd,".claude"),{recursive:true});
  execFileSync("git",["init","-q",cwd]);
  writeFileSync(join(cwd,".claude/decision-wiki.json"), JSON.stringify({version:1,modules:{
    invoice:{globs:["src/**"]}, import:{globs:["src/billing/**"]}, other:{globs:["ui/**"]},
  }}));
  enableProject(cwd);
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  return cwd;
}
function fire(cwd, action, ...args) {
  return JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"test-review-session.mjs"),action,cwd,...args],
    {encoding:"utf8"}));
}

for (const host of ["claude","codex"]) {
  test(host + " rereads every overlap and global for a new request without acknowledging it", t=>{
    const cwd=setup(t);
    const invoice=join(cwd,"src/billing/test.ts");
    mkdirSync(dirname(invoice),{recursive:true});
    writeFileSync(invoice,"untouched");
    const wiki = openWiki(cwd);
    const original = wiki.record(entry);
    wiki.record({...entry,modules:["*"],statement:"global rule"});
    wiki.record({...entry,modules:["import"],statement:"import rule"});
    const input = {cwd, session_id:"session", ...(host==="codex" ? {turn_id:"turn"} : {})};
    fire(cwd,"setup",host,input.session_id,"invoice");
    const attempt = (id,file=invoice)=>hook("pre-tool-use",{
      ...input,tool_name:"Edit",tool_use_id:id,tool_input:{file_path:file}
    },host)?.hookSpecificOutput;
    const advance = (id,response)=>{
      if (host==="codex") hook("pre-model-request",input,host);
      else hook("post-tool-batch",{...input,tool_calls:[{tool_use_id:id,tool_response:response}]},host);
    };
    const denial=(id,first=false,file=invoice)=>{
      const result=attempt(id,file);
      assert.equal(result.permissionDecision,"deny");
      const response=result.additionalContext??result.permissionDecisionReason;
      if (file === invoice) {
        for(const part of ["global rule","import rule",entry.rationale,entry.reversal]) assert.ok(response.includes(part));
      }
      if (!first) assert.ok(response.includes("Task messages"));
      return response;
    };
    advance("one",denial("one",true));
    assert.equal(attempt("two"),undefined);
    const other=join(cwd,"ui/other.ts");
    advance("three",denial("three",true,other));
    const ab=fire(cwd,"post","alpha");
    fire(cwd,"ack",ab.request);
    assert.equal(attempt("four"),undefined);
    const pending=fire(cwd,"post","bravo");
    assert.equal(attempt("five",other),undefined);
    const response=denial("six");
    assert.ok(response.includes("bravo"));
    assert.equal(attempt("sibling").permissionDecision,"deny");
    fire(cwd,"post","charlie");
    wiki.record({...entry,supersedes:original.id,statement:"new units"});
    advance("six",response);
    const latest=denial("seven");
    assert.ok(latest.includes("charlie")&&latest.includes("new units"));
    advance("seven",latest);
    assert.equal(attempt("eight"),undefined);
    assert.equal(fire(cwd,"pending").find(r=>r.request===pending.request).ack,null);
    assert.equal(readFileSync(invoice,"utf8"),"untouched");
    hook("post-compact",input,host);
    assert.equal(attempt("again").permissionDecision,"deny");
    const db=join(dirname(projectLocation(cwd).file),"project-memory-v1/review.sqlite");
    renameSync(db,db+".offline");
    assert.match(attempt("fail").permissionDecisionReason,/Cannot verify/);
  });
}

function writer(cwd, bundled, args) {
  const argv=bundled?["--input-type=module","-e",
    "import {openWiki} from "+JSON.stringify(plugin)+"; openWiki(process.cwd()).record("+JSON.stringify(args)+");"]
    : [cli,"-C",cwd,"decide","--statement",args.statement,"--module","invoice","--rationale",args.rationale,
       ...(args.supersedes?["--supersedes",args.supersedes]:[])];
  return new Promise((resolve,reject)=>{
    const proc=spawn(process.execPath,argv,{cwd,stdio:"ignore"});
    proc.once("error",reject);
    proc.once("close",resolve);
  });
}
test("a broken index cannot be laundered by the next writer", t => {
  const cwd = setup(t);
  const wiki = openWiki(cwd);
  wiki.record(entry);
  const path = join(cwd,"decisions/.index.json");
  writeFileSync(path,'{"D-0001":');
  assert.throws(()=>wiki.record(entry),/decision index/);
  assert.equal(readFileSync(path,"utf8"),'{"D-0001":');
});
for (const [a,b,mode] of [[false,false,"standalone"],[true,true,"bundled"],[true,false,"mixed"]]) {
  test(mode+" serializes replacement, preserves originals and admits independent appends",async t=>{
    const cwd=setup(t);
    const wiki=openWiki(cwd);
    const first=wiki.record(entry);
    const original=readFileSync(join(cwd,first.path),"utf8");
    const results=await Promise.all([a,b].map((mode,i)=>writer(cwd,mode,{
      ...entry,statement:"new "+i,rationale:"Because. ".repeat(5000),supersedes:first.id,
    })));
    assert.deepEqual([...results].sort(),[0,1]);
    const next=wiki.decision(first.id).supersededBy;
    assert.equal(wiki.decision(next).sections.Statement,"new "+results.indexOf(0));
    assert.equal(readFileSync(join(cwd,first.path),"utf8"),original);
    assert.deepEqual(await Promise.all([writer(cwd,a,entry),writer(cwd,b,entry)]),[0,0]);
    assert.equal(Object.keys(JSON.parse(readFileSync(join(cwd,"decisions/.index.json")))).length,4);
    assert.equal(wiki.decision("D-0004").sections.Statement,entry.statement);
  });
}
