// The Hub's public operation surface is the only journal source. Clients
// never open a WorkspaceCell or consume the existing impact cursor.
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { invoke, request } from "./memory.mjs";

function same(value, expected) {
  if (value !== expected) throw Error("UNVERIFIED");
}

export async function relay(hub, local) {
  const plan = local("hubPlan");
  const {scope, teamRunId} = plan;
  const outcomes = [];
  for (const action of plan.items) {
    const command = { id: "uc-" + action.id, teamRunId, correlationId: action.id };
    const args = {...scope,...action.args,command};
    if (action.method === "postMessage") {
      const {problemId,content} = action.args;
      const current = (await hub("listProblems",scope)).problems.find(p=>p.id===problemId);
      if (!action.owner || !current || current.assignedTo !== action.owner) throw Error("FENCED");
      const read = async () => {
        const result = await hub("readChannel",{...scope,problemId});
        same(result.problemId,problemId);
        return result.messages.find(m=>m.id==="msg:"+command.id);
      };
      let saved = await read();
      if (!saved) {
        const written = await hub(action.method,args);
        same(written.coordination?.backend,"celld");
        saved = await read();
      }
      if (!saved) throw Error("UNVERIFIED");
      same(saved.agentId,scope.agentId);
      same(saved.content,content);
      outcomes.push(local("hubReceipt",{local:action.id,external:saved.id}).receipt);
    } else {
      same(action.method,"recordWorkChange");
      const result = await hub(action.method,args);
      same(result.coordination?.backend,"celld");
      same(result.change?.changeId,"chg:"+command.id);
      const {impacts} = await hub("listImpacts",scope);
      const matching = impacts.filter(item=>item.changeId===result.change.changeId);
      same(matching.length,result.impactIds.length);
      const after = result.coordination.firstEventSequence;
      if (typeof after === "number") {
        const {events} = await hub("readWorkspaceEvents",{...scope,after:after-1,limit:1});
        same(events[0]?.data?.change?.changeId,result.change.changeId);
      }
      outcomes.push(local("hubReceipt",{local:action.id,external:result.change.changeId,
        impacts:matching.map(({impactId,targetProblemId,targetAgentId,targetIntentGeneration,changeId})=>
          ({impactId,targetProblemId,targetAgentId,targetIntentGeneration,changeId})),
      }).receipt);
    }
  }
  return outcomes;
}

export async function importNextPage(hub,local) {
  const { workspaceId, agentId, epoch, after, generation } = local("feed").items[0];
  const page = await hub("readWorkspaceEvents",{workspaceId,agentId,after,limit:100});
  same(page.coordination?.backend,"celld");
  // No unapproved fields, content, path, agent identity or wiki reaches intake.
  const events = page.events.map(({sequence,aggregateRevision,workspaceId,eventId,type,schemaVersion,commandId})=>
    ({sequence,aggregateRevision,workspaceId,eventId,type,schemaVersion,commandId}));
  return local("importPage",{epoch,generation,events}).receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode,cwd] = process.argv.slice(2);
  const file = projectLocation(cwd).file;
  const db = new DatabaseSync(file,{readOnly:true});
  const config = db.prepare("SELECT url,workspace_id FROM project WHERE id=1").get();
  db.close();
  if (!["relay","import"].includes(mode) || !config.workspace_id) throw Error("UNAUTHENTICATED");
  const route = connectHub(config.url);
  const bound = (method,args) => {
    same(args.workspaceId,config.workspace_id);
    return route.hub(method,args);
  };
  const local = (op,params={})=>invoke(cwd,process.env.UC_MEMORY_HUB_KEY,request(op,params));
  console.log(JSON.stringify(await (mode==="relay"?relay:importNextPage)(bound,local)));
}
