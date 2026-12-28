// Run from assigned baseline worktree. Only the TypeScript extension resolution changes.
import {registerHooks} from "node:module"
import {pathToFileURL} from "node:url"
import assert from "node:assert/strict"
const reducerURL = pathToFileURL(process.cwd()+"/src/celld/domain/reducer.ts").href
registerHooks({resolve(spec,context,next){
  if (context.parentURL===reducerURL && ["./state.js","../errors.js"].includes(spec)) return next(spec.slice(0,-2)+"ts",context)
  return next(spec,context)
}})
const {reduce,scopesOverlap,apply} = await import(reducerURL)
const family="contract:api", v1=family+"@1", v2=family+"@2", now="2026-12-28T14:00:00Z"
function scenario(subscribe,publish,{expiry="2026-12-29T00:00:00Z",severity="advisory",ack=false}={}){
  let state=null,rev=0, serial=0
  function send(operation,actorId,payload,allowReject=false){
    const cmd = {commandId:"test"+(++serial),operation,actorId,payload,workspaceId:"test",issuedAt:now,context:{teamRunId:"enrollment",processRunId:"run-X"}}
    const out=reduce(state,cmd,rev)
    if(!allowReject)assert.equal(out.ok,true,JSON.stringify(out.rejection))
    if(out.ok){
      assert.deepEqual(out.events.reduce((s,e)=>apply(s,e),state),out.state)
      state=out.state; rev++
    }
    return out
  }
  send("create_workspace","p",{name:"test",description:"synthetic"})
  send("join_workspace","c",{})
  const problemId=send("create_problem","c",{title:"consumer",description:"fixture"}).result.problem.id
  send("claim_problem","c",{problemId})
  const intent=send("declare_work_intent","c",{problemId,contractRefs:subscribe,leaseUntil:expiry}).result.intent
  const change=send("record_work_change","p",{kind:"publish",summary:"api v2",contractRefs:publish,severity})
  const impacts=change.result.impactIds
  if (impacts.length && ack) send("acknowledge_impact","c",{impactId:impacts[0],disposition:"accepted"})
  const result=send("update_problem","c",{problemId,intentGeneration:intent.generation,status:"resolved",resolution:"completed",output:{stillUses:v1}},true)
  return {impacts:impacts.length,events:change.events.map(e=>e.type),outcome:result.ok?"accepted":result.rejection.code, generation:intent.generation}
}
const tests={
  changedSpecificOnly:scenario([v1],[v2]),
  familyAdvisory:scenario([family,v1],[family,v2]),
  familyBlocking:scenario([family,v1],[family,v2],{severity:"blocking"}),
  familyAcknowledged:scenario([family,v1],[family,v2],{severity:"blocking",ack:true}),
  familyExpired:scenario([family,v1],[family,v2],{expiry:now}),
  citedE8:[["src/celld/client.ts","src/**"],["src/celld/client.ts","src"],["src/celld/client.ts","src/celld"],["src","src/**"],["src/celldx","src/celld"],["docs/a.md","docs/**"]].map(pair=>scopesOverlap(...pair))
}
assert.equal(tests.changedSpecificOnly.impacts,0)
assert.equal(tests.familyAdvisory.impacts,1)
assert.equal(tests.familyBlocking.outcome,"BLOCKING_IMPACT_UNACKNOWLEDGED")
assert.equal(tests.familyAcknowledged.outcome,"accepted")
assert.equal(tests.familyExpired.impacts,0)
console.log(JSON.stringify(tests,null,2))
