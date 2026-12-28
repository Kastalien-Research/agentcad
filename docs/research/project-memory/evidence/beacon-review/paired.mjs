// Independent paired variant of Beacon E9. No model or provider. All schedules precomputed.
import assert from 'node:assert/strict'
function rng(s){return () => {
  s=(s+0x6d2b79f5)|0
  let t=Math.imul(s^(s>>>15),s|1)
  t^=t+Math.imul(t^(t>>>7),61|t)
  return ((t^(t>>>14))>>>0)/4294967296
}}
const random=rng(20261228), N=2000, K=5
const combinations=[]
for(const pSelf of [0,.5,1]) for(const pInvalid of [0,.7]) combinations.push({pSelf,pInvalid,arms:[0,0,0].map(()=>({before:0,miss:0})),diffSum:0,diffSquared:0})
function pick(rows, boost){
  return rows.map(x=>[x.i,x.raw+(x.old ? boost : 0)]).sort((l,r)=>r[1]-l[1]||l[0]-r[0]).slice(0,K).map(x=>x[0])
}
function mix(query,steered){
  return [...new Set([...query.slice(0,3),...steered])].slice(0,K)
}
for(let episode=0;episode<N;episode++){
  const prior=Math.floor(random()*12)
  const replacement=(prior+1+Math.floor(random()*11))%12
  const invalidation=random()
  const base=Array.from({length:96},()=>random())
  const schedule=Array.from({length:7},()=>{
    const self=random()
    const docs=base.map((score,i)=>({i,raw:.7*score+.3*random(),old:i%12===prior}))
    const rankings=[0,.6,1.2].map(boost=>pick(docs,boost))
    for(const r of rankings) assert.deepEqual(mix(r,r),r)
    return {self,rankings}
  })
  for(const combo of combinations){
    const found=[false,false,false]
    for(const [step,{self,rankings}] of schedule.entries()){
      const active=step===0||invalidation>=combo.pInvalid
      const own=Number(active&&self<combo.pSelf)
      const plain=rankings[own], added=rankings[own+Number(active)]
      // The reserve comes from the actual query, including any self-authored bias.
      const arms=[plain,added,mix(plain,added)]
      for(const [index,list] of arms.entries()){
        if(step===0) combo.arms[index].before+=Number(list.some(i=>i%12===prior))
        else if(list.some(i=>i%12===replacement))found[index]=true
      }
    }
    for(const [index,hit] of found.entries())combo.arms[index].miss+=Number(!hit)
    const gap=Number(!found[2])-Number(!found[0])
    combo.diffSum+=gap
    combo.diffSquared+=gap*gap
  }
}
const pct=x=>Number((100*x).toFixed(2))
const rows=combinations.map(({pSelf,pInvalid,arms,diffSum,diffSquared})=>{
  const mean=diffSum/N
  const se=Math.sqrt((diffSquared-diffSum*diffSum/N)/((N-1)*N))
  return {pSelf,pInvalid,arms:arms.map(({before,miss},i)=>({name:["C","D naive","D guarded"][i],before,miss})),guarded_minus_C_miss_pp:pct(mean),paired_approx_95_pp:[pct(mean-1.96*se),pct(mean+1.96*se)]}
})
console.log(JSON.stringify({N,seed:20261228,steps_after_reversal:6,k:K,zero_strength_equal:true,rows},null,2))
