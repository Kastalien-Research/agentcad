// Use the actual npm tarball, isolated from both checkouts and installed
// clients. Every command points to the same throwaway Markdown project.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("packed standalone and pinned CLI can exchange and preserve a v1 ledger", t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "uc-standalone-")));
  t.after(()=>rmSync(temp,{force:true,recursive:true}));
  const root = join(temp,"project");
  const pin = join(temp,"pin");
  const source = join(import.meta.dirname,"../packages/decision-wiki");
  const candidate = join(temp,"package");
  const env = {HOME:temp,PATH:process.env.PATH,npm_config_cache:join(temp,"npm"),NO_UPDATE_NOTIFIER:"1"};
  const run = (program, args, options={}) => execFileSync(program,args,{cwd:temp,env,encoding:"utf8",...options});
  const [archive] = JSON.parse(run("npm",["pack",source,"--ignore-scripts","--offline","--json"]));
  run("tar",["-xzf",archive.filename]);
  assert.match(readFileSync(join(candidate,"LICENSE"),"utf8"),/MIT/);
  cpSync(realpathSync(join(import.meta.dirname,"../node_modules/decision-wiki")),pin,{recursive:true});
  mkdirSync(join(root,".claude"),{recursive:true});
  writeFileSync(join(root,".claude/decision-wiki.json"),JSON.stringify({
    version:1,modules:{service:{globs:["src/**"]}},
  }));
  run("git",["init","-q",root]);
  const cli = (owner,...args) => run("sh",[join(owner,"bin/decision-wiki"),"-C",root,...args]);
  cli(pin,"decide","--module","service","--statement","Use original units.","--rationale","Legacy contract.",
    "--reversal","When superseded.");
  const decisions = join(root,"decisions");
  const first = readFileSync(join(decisions,"D-0001.md"));
  cli(candidate,"lint");
  cli(candidate,"decide","--module","service","--statement","Use revised units.","--rationale","New contract.",
    "--reversal","When withdrawn.","--supersedes","D-0001");
  assert.deepEqual(readFileSync(join(decisions,"D-0001.md")),first);
  const ledger = () => readdirSync(decisions).sort().map(name=>[name,readFileSync(join(decisions,name))]);
  const baseline = ledger();
  for (const owner of [pin,candidate]) {
    cli(owner,"lint");
    const input = {session_id:owner===pin?"old":"candidate",cwd:root,hook_event_name:"PreToolUse",
      tool_use_id:"attempt",tool_name:"Edit",tool_input:{file_path:join(root,"src/example.ts")}};
    const denial = JSON.parse(run("sh",[join(owner,"bin/decision-wiki"),"-C",root,"hook","pre-tool-use"],
      {input:JSON.stringify(input)})).hookSpecificOutput;
    assert.equal(denial.permissionDecision,"deny");
    assert.match(denial.permissionDecisionReason,/New contract\./);
    assert.match(denial.permissionDecisionReason,/When withdrawn\./);
    assert.doesNotMatch(denial.permissionDecisionReason,/Legacy contract\./);
    assert.deepEqual(ledger(),baseline);
  }
});
