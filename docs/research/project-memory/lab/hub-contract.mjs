// Offline. Reads three pinned TypeScript files from git, never opens a live Hub.
import {stripTypeScriptTypes} from 'node:module'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'

const base = '8f95a1f833f8a7ce334d6c5ab8d36ec30dc46920'
const source = file => stripTypeScriptTypes(execFileSync('git',
  ['show', base + ':src/celld/' + file + '.ts'], {encoding:'utf8'}))
const uri = js => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
const {reduce, apply, scopesOverlap} = await import(uri(source('domain/reducer')
  .replace('../errors.js',uri(source('errors')))
  .replace('./state.js',uri(source('domain/state')))))

function run(subscription, notice, expiry = 50, sameActor = false) {
  let state=null, rev=0, serial=0
  const send=(operation,actorId,payload,expect=null,teamRunId='team1')=>{
    const cmd={operation,workspaceId:'w',actorId,commandId:'k'+ ++serial,payload,
      issuedAt:new Date(serial*1000).toISOString(),context:{teamRunId}}
    const out=reduce(state,cmd,rev)
    if (expect) {
      assert.equal(out.rejection.code,expect)
      return out.rejection.code
    }
    assert.ok(out.ok, JSON.stringify(out.rejection))
    assert.deepEqual(out.events.reduce(apply,state),out.state)
    rev++
    state=out.state
    return out.result
  }
  send('create_workspace','writer',{name:'study',description:'synthetic'})
  send('join_workspace','reader',{})
  const {problem:{id:problemId}}=send('create_problem','reader',{title:'use',description:'consumer'})
  send('claim_problem','reader',{problemId})
  const declare=()=>send('declare_work_intent','reader',{problemId,readScopes:['ui'],contractRefs:subscription,
    leaseUntil:new Date(expiry*1000).toISOString()})
  declare()
  const report=send('record_work_change',sameActor?'reader':'writer',{kind:'contract_changed',summary:'v2 is available',
    scopes:['service'],contractRefs:notice,severity:'blocking'},null,'team2')
  const {intent}=declare()
  const payload={problemId,intentGeneration:intent.generation,status:'resolved',resolution:'test only',output:{pin:'v1'}}
  const result={pings:report.impactCount}
  if(report.impactCount) {
    result.preAck=send('update_problem','reader',payload,'BLOCKING_IMPACT_UNACKNOWLEDGED')
    send('post_message','reader',{problemId,content:'v2 is available. Test the existing pin.'})
    send('acknowledge_impact','reader',{impactId:report.impactIds[0],disposition:'accepted'})
  }
  const {problem}=send('update_problem','reader',payload)
  result.storedPin=problem.output.pin
  return result
}
const data={
  versionOnly:run(['price@1'],['price@2']),
  stableAlso:run(['price','price@1'],['price','price@2']),
  expired:run(['price'],['price'],6),
  sameActor:run(['price'],['price'],50,true),
  glob:scopesOverlap('src/**','src/celld/client.ts'),
  literal:scopesOverlap('src','src/celld/client.ts')
}
assert.deepEqual(Object.values(data).slice(0,4).map(x=>x.pings),[0,1,0,0])
assert.equal(data.stableAlso.storedPin,'v1')
assert.equal(data.glob,false)
assert.equal(data.literal,true)
console.log(JSON.stringify(data,null,2))
