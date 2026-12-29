import { afterEach, beforeEach, expect, test } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Owner, type Session } from "../authority.js";
import { invoke, protocol } from "../broker.js";
import { capture, withdraw, fenceSource, release } from "../intake.js";
import { createVault, grantPublication, rebuild, usingVault } from "../vault.js";
import { type Data, decode, hash, random } from "../kernel.js";
import { observe } from "../observer.js";
import { beginImport, importPage } from "../hub.js";
import { topicStudy } from "../links.js";

let a: Owner;
let root: string;
let files: string[];
let now: number;
let host: Session;
let executor: Session;
let reporter: Session;
let other: Session;
let alias: string;
const flags = ["capture","bodies","sql","publish","team","state","import"];
const kinds = ["opened","closed","reset","proposal","dispatched","denied","test_result","effect","error","report",
  "claim","challenge","ground","measurement","hub_post","hub_change","gap","timeout","returned","stop"];
const settings = { kinds, bodies: ["test_result","report","effect"], binary: ["effect"], ttlMs: 300000, model: true };
const send = (s: Session, op: string, p: Data = {}, requestId = random()) => invoke(s, { schema: protocol, requestId, op, params: p });
const data = (value: string, fields: Data = {}) => ({ kind:"test_result", nonce:random(), text:value, fields:{result:"failure"}, ...fields });
const open = (who: Session, ref: string, more: Data = {}) => send(who, "read", { ref, ...more }).items[0];

function issue(role: string, rights: string[], info: Data = {}) {
  const token = a.issue({ role, rights, tree: root, actor: "alice", native: "session1", host: "codex",
    expires: now + 3600000, audience: "mine", ...info });
  return a.session(token, root);
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "uc-history-")));
  now = 5000;
  const directory = join(root,"private");
  Owner.initialize(directory, "fixture", flags);
  a = new Owner(directory, () => now);
  alias = createVault(a,"mine","alice",settings).uid;
  const project = createVault(a,"shared",null,settings).uid;
  files = [alias,project].map(uid => join(directory,uid+".sqlite"));
  host = issue("host",["capture"]);
  executor = issue("executor",["executor"]);
  reporter = issue("agent",["report","read"]);
  other = issue("reader",["read"],{ audience:"shared", actor:"bob", host:"claude" });
});
afterEach(() => {
  a.close();
  rmSync(root,{ recursive:true,force:true });
});

test("capture is separately disabled and grants reject project, device and impersonation attempts", () => {
  expect(() => a.session("forged",root)).toThrow("UNAUTHENTICATED");
  expect(() => a.authenticate(host.principal.digest,a.root)).toThrow("UNAUTHENTICATED");
  expect(() => issue("agent",["executor"])).toThrow();
  expect(() => issue("reader",["read"],{ actor:"bob" })).toThrow();
  expect(() => send(reporter,"report",{kind:"measurement"})).toThrow();
  expect(() => send(reporter,"report",{actor:"bob",text:"hello"})).toThrow();
  expect(() => capture(host,[data("forged")])).toThrow();
  expect(() => decode('{"op":"read","\\u006fp":"report"}')).toThrow("INVALID");
  expect(() => decode('{"bad":9007199254740993}')).toThrow("INVALID");
  a.configure([]);
  expect(() => capture(host,[{kind:"opened",nonce:"open"}])).toThrow("UNSUPPORTED");
  expect(() => send(other,"sessions")).toThrow("UNSUPPORTED");
  expect(() => send(reporter,"query",{sql:"SELECT * FROM events"})).toThrow("UNSUPPORTED");
  expect(send(reporter,"sessions").items).toEqual([]);
  a.revoke(reporter.principal.digest);
  expect(() => send(reporter,"sessions")).toThrow("UNAUTHENTICATED");
});

test("UTF-8 and grapheme boundaries are checked against the full authenticated byte string, including zero-length reads", () => {
  const value = "x".repeat(65535)+"€e\u0301😀tail";
  const bytes = Buffer.from(value);
  const ref = capture(executor,[data(value)])[0].ref!;
  const pieces = [open(reporter,ref),open(reporter,ref,{lo:65536})];
  expect(Buffer.concat(pieces.map(p=>Buffer.from(p.data,"base64"))).equals(bytes)).toBe(true);
  expect(pieces[0].digest).toBe(hash(bytes));
  for (const [lo,hi] of [[65535,65536],[65536,65536],[65535,65539],[65539,65541],[65541,65543]]) {
    expect(() => open(reporter,ref,{lo,hi,encoding:"text"})).toThrow("BYTE_BOUNDARY");
  }
  expect(open(reporter,ref,{lo:65535,hi:65545,encoding:"text"}).data).toBe("€e\u0301😀");
  expect(open(reporter,ref,{lo:65541,hi:65541,encoding:"text"}).data).toBe("");
  expect(() => open(reporter,ref,{lo:0,hi:65537})).toThrow();
  const blob = capture(executor,[{kind:"effect",nonce:"binary",fields:{result:"unknown"},base64:"AP8A"}])[0].ref!;
  expect(open(reporter,blob).data).toBe("AP8A");
  expect(() => open(reporter,blob,{encoding:"text"})).toThrow("BYTE_BOUNDARY");
  const zero = capture(executor,[data("")])[0].ref!;
  expect(open(reporter,zero).digest).toBe(hash(""));
});

test("classify complete units, reject nested secrets before storage, withhold over-quota bodies and leave no raw markers", () => {
  const values = ["a".repeat(65532)+"secret=badmarker", '{"nested":{"pass\\u0077ord":"badmarker"}}',
    "https://example.org/?key=badmarker","Decision context for module badmarker"];
  const receipts = capture(executor,values.map(v=>data(v)));
  for (const r of receipts) {
    expect(r.fidelity).toBe("withheld");
    expect(() => open(reporter,r.ref!)).toThrow("UNAVAILABLE");
  }
  expect(send(reporter,"search",{terms:["badmarker"]}).items).toEqual([]);
  expect(readFileSync(files[0]).includes(Buffer.from("badmarker"))).toBe(false);
  createVault(a,"small","alice",{...settings,quota:8});
  const little = issue("executor",["executor"],{audience:"small"});
  expect(capture(little,[data("12345678"),data("9")]).map(r=>r.fidelity)).toEqual(["exact","quota"]);
});

test("bind stream, event positions, nonces and aliases atomically. Roll back incomplete batches and never revive a suppressed source", () => {
  const input = data("A failed test",{nonce:"once",native:"source",pos:1});
  const original = capture(executor,[input]);
  expect(capture(executor,[input])).toEqual(original);
  expect(() => capture(executor,[{...input,text:"changed"}])).toThrow("KEY_REUSED");
  expect(() => capture(executor,[data("rollback"),data("missing",{pos:5})])).toThrow("RESYNC");
  expect(send(reporter,"search",{terms:["rollback"]}).items).toEqual([]);
  capture(executor,[{kind:"gap",pos:2,last:4,nonce:"gap"}]);
  expect(capture(executor,[{...input,nonce:"alternate",pos:5}])).toEqual(original);
  expect(send(reporter,"search",{terms:["failed"]}).items).toHaveLength(1);
  expect(send(reporter,"coverage").coverage.knownGaps).toBe(true);
  fenceSource(a,executor,"lost");
  expect(capture(executor,[data("ghost",{native:"lost",pos:6})])[0].withheld).toBe(true);
  withdraw(a,"mine",original[0].ref!);
  expect(() => capture(executor,[input])).toThrow("UNAVAILABLE");
  expect(capture(executor,[{...input,nonce:"new",pos:7}])[0].withheld).toBe(true);
  expect(send(reporter,"search",{terms:["failed","ghost"]}).items).toEqual([]);
});

test("a team reader recovers released evidence without personal handles, private ranking changes or stale cursors", () => {
  grantPublication(a,"mine","shared",["test_result"],now+100000);
  const personal = capture(executor,[data("price record"),data("price total")]);
  const initial = send(other,"search",{terms:["price"],limit:1});
  expect(initial.items[0].ref).not.toBe(personal[0].ref);
  expect(() => open(other,personal[0].ref!)).toThrow("UNAVAILABLE");
  for (let i=0;i<30;i++) send(reporter,"report",{text:"price price privatecontrol"});
  expect(send(other,"search",{terms:["price"],limit:1}).items).toEqual(initial.items);
  expect(send(other,"search",{terms:["price"],limit:1,cursor:initial.next}).items).toHaveLength(1);
  expect(() => send(other,"search",{terms:["total"],limit:1,cursor:initial.next})).toThrow("STALE_VIEW");
  const privateOnly = capture(executor,[{kind:"effect",nonce:"effect",text:"manual",fields:{result:"success"}}])[0];
  expect(send(other,"search",{terms:["manual"]}).items).toHaveLength(0);
  const shared = release(a,"mine","shared",privateOnly.ref!);
  expect(open(other,shared.ref,{encoding:"text"}).data).toBe("manual");
  withdraw(a,"mine",privateOnly.ref!);
  expect(() => open(other,shared.ref)).toThrow("UNAVAILABLE");
  expect(() => send(other,"search",{terms:["price"],limit:1,cursor:initial.next})).toThrow("STALE_VIEW");
});

test("an older archive is quarantined by independent controls. A verified rebuild preserves bytes and rotation retires addresses", () => {
  const ref = capture(executor,[data("original")])[0].ref!;
  const backup = join(root,"backup");
  copyFileSync(files[0],backup);
  rebuild(a,"mine");
  expect(open(reporter,ref,{encoding:"text"}).data).toBe("original");
  rebuild(a,"mine",true);
  expect(() => open(reporter,ref)).toThrow("UNAVAILABLE");
  const next = send(reporter,"search",{terms:["original"]}).items[0].ref;
  expect(next).not.toBe(ref);
  expect(() => capture(executor,[data("later")])).toThrow("FENCED");
  withdraw(a,"mine",next);
  copyFileSync(backup,files[0]);
  expect(() => send(reporter,"sessions")).toThrow("FENCED");
  expect(() => rebuild(a,"mine",true)).toThrow("FENCED");
});

test("SQL preserves exact Unicode prefixes and an oversized grapheme cannot poison unrelated aggregates", () => {
  const a = "a".repeat(511);
  const fit = "b".repeat(510) + "🍋";
  const inputs = [a + "🍋 tail", fit, a + "e\u0301", a + "👨‍👩‍👧‍👦", "e" + "\u0301".repeat(513)];
  const events = capture(executor, inputs.map(t => data(t)));
  const sql = (query: string) => send(reporter, "query", { sql: query }).items;
  expect(sql("SELECT count(*) AS n FROM events")).toEqual([{ n: inputs.length }]);
  const rows = sql("SELECT text, fidelity FROM events ORDER BY ordinal");
  expect(rows.map((row: Data) => row.text)).toEqual([a, fit, a, a, ""]);
  expect(rows.map((row: Data) => row.fidelity)).toEqual(["excerpt", "exact", "excerpt", "excerpt", "excerpt"]);
  for (const [i, row] of rows.entries()) {
    expect(open(reporter, events[i].ref!, { encoding: "text", hi: Buffer.byteLength(row.text) }).data).toBe(row.text);
    expect(open(reporter, events[i].ref!, { encoding: "text" }).data).toBe(inputs[i]);
  }
});

test("a worker timeout never releases staged output or retries, and exact reads remain available", () => {
  const [event] = capture(executor, [data("independent exact read")]);
  const count = () => send(reporter, "query", { sql: "SELECT count(*) AS n FROM events" }).items;
  expect(count()).toEqual([{ n: 1 }]);
  const path = process.env.PATH;
  const worker = join(root, "python3");
  try {
    process.env.PATH = root;
    expect(() => count()).toThrow(/^UNAVAILABLE$/);
    writeFileSync(worker, `#!/bin/sh
printf x >> "$0.calls"
printf '[{"n":999}]'
printf 'unreleased worker detail' >&2
exec /bin/sleep 3
`, { mode: 0o700 });
    expect(() => count()).toThrow(/^BUSY$/);
    expect(readFileSync(worker + ".calls", "utf8")).toBe("x");
    expect(open(reporter, event.ref!, { encoding: "text" }).data).toBe("independent exact read");
    writeFileSync(worker, "#!/bin/sh\nprintf 'incomplete worker output'\n");
    expect(() => count()).toThrow(/^UNAVAILABLE$/);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  expect(() => send(reporter, "query", { sql: "PRAGMA database_list" })).toThrow(/^QUERY_REJECTED$/);
  expect(count()).toEqual([{ n: 1 }]);
});

test("instruction exhaustion reports BUSY instead of returning an incomplete aggregate", () => {
  capture(executor, Array.from({ length: 64 }, () => data("admitted")));
  expect(() => send(reporter, "query", {
    sql: "SELECT count(*) AS n FROM events a JOIN events b JOIN events c",
  })).toThrow(/^BUSY$/);
  expect(send(reporter, "query", { sql: "SELECT count(*) AS n FROM events" }).items).toEqual([{ n: 64 }]);
});

test("the query worker sees only approved relations and never returns a partial aggregate or engine error", () => {
  capture(executor,[data("typed evidence",{turn:"t1"})]);
  const sql = (q:string,bindings:unknown[]=[])=>send(reporter,"query",{sql:q,bindings}).items;
  expect(sql("SELECT count(*) AS n FROM events WHERE kind = ?",["test_result"])).toEqual([{n:1}]);
  expect(sql("SELECT e.text, s.actor_ref FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref LIMIT 25"))
    .toEqual([{text:"typed evidence",actor_ref:"alice"}]);
  for (const q of ["SELECT * FROM sqlite_schema","SELECT * FROM grants","SELECT * FROM events; SELECT 1",
    "PRAGMA database_list","ATTACH DATABASE ? AS x","SELECT randomblob(10) FROM events",
    "SELECT * FROM json_each(?)","WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x",
    "SELECT e.ref FROM events e, events g", "SELECT e.ref FROM events e JOIN events b JOIN events c JOIN events d JOIN events f JOIN events g"]) {
    expect(() => sql(q)).toThrow("QUERY_REJECTED");
  }
});

test("callback metadata preserves attempted calls, child attribution, stop, denial, and gaps without treating a response as success", () => {
  const base = {session_id:"session1",cwd:root,tool_name:"Bash",tool_use_id:"one",turn_id:"a",tool_input:{command:"do not store"}};
  observe(host,"codex",{...base,hook_event_name:"PreToolUse"});
  observe(host,"codex",{...base,hook_event_name:"PostToolUse",tool_response:"not an executor"});
  observe(host,"codex",{session_id:"session1",cwd:root,hook_event_name:"Stop"});
  expect(() => observe(host,"codex",{...base,agent_id:"child",hook_event_name:"PreToolUse"})).toThrow("UNAUTHENTICATED");
  const child = issue("host",["capture"],{child:"child"});
  observe(child,"codex",{...base,agent_id:"child",hook_event_name:"PreToolUse"});
  observe(child,"codex",{...base,agent_id:"child",hook_event_name:"PermissionDenied"});
  const rows = send(reporter,"query",{sql:"SELECT grounding_status, result FROM actions ORDER BY result"}).items;
  expect(rows).toEqual([{grounding_status:"unreported",result:"denied"},{grounding_status:"unreported",result:"unknown"}]);
  expect(send(reporter,"sessions").items.map((r:Data)=>r.child).sort()).toEqual([false,true]);
  expect(send(reporter,"query",{sql:"SELECT kind FROM events WHERE kind = ?",bindings:["stop"]}).items).toHaveLength(1);
  expect(readFileSync(files[0]).includes(Buffer.from("do not store"))).toBe(false);
});

test("correct target-specific citations across overlapping modules without inventing a cross product", () => {
  const map = (path:string)=>({modules:path.startsWith("src/")?["api","core"]:["docs"],revision:"branch2"});
  const grounding = {status:"cited",sources:["src/a","src/b"].map(target=>({resource:"k8s/jobs",revision:"r1",
    locator:"backoff",property:"retry",target}))};
  const proposal = capture(host,[{kind:"proposal",action:"proposed",nonce:"first",fields:{targets:["src/a","src/b","doc/path"],grounding}}],map)[0];
  capture(executor,[data("failed",{action:"proposed"})]);
  const matches = send(reporter,"sources",{resource:"k8s/jobs"}).items;
  expect(matches).toHaveLength(2);
  expect(matches.every((m:Data)=>m.result==="failure" && m.resolution==="unverified")).toBe(true);
  expect(send(reporter,"sources",{module:matches[0].module_ref}).items[0]).toEqual(matches[0]);
  const replacement = send(reporter,"ground",{action:"proposed",fields:{proposal:proposal.ref,supersedes:proposal.ref,grounding:{status:"none"}}});
  expect(send(reporter,"sources",{resource:"k8s/jobs"}).items).toHaveLength(0);
  expect(() => send(reporter,"ground",{action:"proposed",fields:{proposal:proposal.ref,supersedes:proposal.ref,grounding}})).toThrow("FENCED");
  expect(replacement.receipt.ref).not.toBe(proposal.ref);
  expect(send(reporter,"query",{sql:"SELECT result, grounding_status FROM actions"}).items).toEqual([{result:"failure",grounding_status:"none"}]);
});

test("module score counts distinct families, includes empty controls and abstains on incomplete comparisons", () => {
  const rows = ["a","b","c"].flatMap(module => Array.from({length:module==="c"?1:12},(_,i)=>({
    module_ref:module,resource_ref:"job"+i,revision_ref:"r1",row_ref:random(),relation:"cited",result:"failure",
  })));
  const p = {complete:true,topics:["k8s"],sizes:{a:300,b:300000,c:3,d:300,e:1200,f:900,g:1500,h:1800},
    tags:Object.fromEntries(rows.map(r=>[r.resource_ref+"@r1",["k8s"]]))};
  const result = topicStudy([...rows,...rows],p);
  expect(result[0].distinct).toBe(12);
  expect(result[0].module).toBe("a");
  expect(result[1].module).toBe("c");
  expect(result.at(-1)!.share).toEqual([null]);
  expect(() => topicStudy(rows,{...p,complete:false})).toThrow("INCOMPLETE");
});

test("journal importer advances by proven sequence only and fences expired workers", async () => {
  const importer = issue("importer",["import"],{host:"hub",task:"ws"});
  const begin = (after:number)=>beginImport(importer,{workspace:"ws",epoch:"new",after,lease:now+100});
  const lease = begin(58);
  const sendPage = (events:number[]) => async (op:string,params:Data) => {
    expect(op).toBe("readWorkspaceEvents");
    expect(params.agentId).toBe("alice");
    return { coordination:{backend:"celld",revision:events.length?33:0}, count:events.length,
      events:events.map(sequence=>({sequence,eventId:"e"+sequence,type:"message_posted",data:{content:"private marker"}})) };
  };
  await expect(importPage(importer,lease,sendPage([59,61]))).rejects.toThrow("RESYNC");
  expect((await importPage(importer,lease,sendPage([59,60]))).cursor).toBe(60);
  expect((await importPage(importer,lease,sendPage([]))).cursor).toBe(60);
  expect(() => begin(60)).toThrow("FENCED");
  now += 101;
  expect(begin(60).fence).toBe(2);
  await expect(importPage(importer,lease,sendPage([61]))).rejects.toThrow("FENCED");
  expect(usingVault(a,"mine",v=>v.db.one("SELECT count(*) n FROM v.events")!.n)).toBe(2);
  expect(readFileSync(files[0]).includes(Buffer.from("private marker"))).toBe(false);
});
test("one-off release needs no standing rule and a bounded export requires a separate grant", () => {
  const [visible, hidden] = capture(executor, [data("manual"), data("hidden")]);
  const shared = release(a, "mine", "shared", visible.ref!);
  expect(open(other, shared.ref, { encoding: "text" }).data).toBe("manual");
  expect(send(other, "search", { terms: ["hidden"] }).items.length).toBe(0);
  expect(() => send(other, "export", { ref: shared.ref })).toThrow("UNSUPPORTED");
  expect(() => issue("reader", ["export"])).toThrow("UNAUTHENTICATED");
  const exporter = issue("reader", ["export"], { destination: "export" });
  expect(send(exporter, "export", { ref: hidden.ref, encoding: "text" }).items[0].data).toBe("hidden");
  expect(() => send(exporter, "sessions")).toThrow("UNSUPPORTED");
  withdraw(a, "mine", visible.ref!);
  expect(() => open(other, shared.ref)).toThrow("UNAVAILABLE");
});

test("selection restricts SQL and expires atomically with an exact read failure", () => {
  const [record] = capture(executor, [data("first", { ttlMs: 10 }), data("second")]);
  const selection = send(reporter, "select", { terms: ["first"] }).selection;
  const request = { sql: "SELECT text FROM events", selection };
  expect(send(reporter, "query", request).items).toEqual([{ text: "first" }]);
  now += 11;
  expect(() => open(reporter, record.ref!)).toThrow("UNAVAILABLE");
  expect(a.db.one("SELECT suppression FROM vaults WHERE alias='mine'")?.suppression).toBe(1);
  expect(() => send(reporter, "query", request)).toThrow("STALE_VIEW");
});

test("search offsets follow original FTS tokens despite case expansion, accent folding and combining boundaries", () => {
  const prefix = "İ".repeat(500) + "  ";
  const body = prefix + "ERROR " + "x".repeat(249) + "e\u0301 café \u0001";
  capture(executor, [data(body)]);
  const hit = send(reporter, "search", { terms: ["error"] }).items[0];
  expect(hit.range).toEqual([1002, 1257]);
  expect(hit.snippet).toBe("ERROR " + "x".repeat(249));
  const precise = open(reporter, hit.ref, { lo: hit.range[0], hi: hit.range[1], encoding: "text" });
  expect(precise.data).toBe(hit.snippet);
  const accent = send(reporter, "search", { terms: ["cafe"] }).items[0];
  expect(accent.snippet).toBe("café \u0001");
});
