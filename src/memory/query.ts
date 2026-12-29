import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expect, Fault, parse } from "./kernel.js";
import { columns } from "./model.js";

const spec = z
  .object({
    sql: z.string().max(4096),
    bindings: z
      .array(z.union([z.null(), z.string().max(1024), z.number().finite()]))
      .max(32)
      .default([]),
  })
  .strict();

// Worker exit codes are internal. Never infer a deadline from a signal,
// elapsed time, query text or the subprocess's diagnostic output.
const timedOut = 124;
const exhausted = 125;

// The interpreter and statement cache die after one execution. Only broker
// supplied table names and columns enter the DDL. The client query never
// enters a connection that has seen a project database, even as an ATTACH.
const program = String.raw`
import json, resource, sqlite3, sys, re, time
sys.tracebacklimit = 0
resource.setrlimit(resource.RLIMIT_FSIZE, (0,0))
resource.setrlimit(resource.RLIMIT_CPU, (1,1))
if sys.platform.startswith("linux"):
    resource.setrlimit(resource.RLIMIT_AS, (64*1024**2,64*1024**2))
payload=json.load(sys.stdin)
tables=payload["schema"]
c=sqlite3.connect(":memory:",cached_statements=0)
c.execute("pragma temp_store=memory")
c.execute("pragma trusted_schema=off")
c.execute("pragma hard_heap_limit=33554432")
for name, cols in tables.items():
    c.execute("create table "+name+"("+",".join(cols)+")")
    c.executemany("insert into "+name+" values("+",".join(["?"]*len(cols))+")",
        ([r.get(k) for k in cols] for r in payload["tables"].get(name,[])))
c.commit()
c.execute("pragma query_only=on")
for key,size in [(sqlite3.SQLITE_LIMIT_LENGTH,65536),(sqlite3.SQLITE_LIMIT_COLUMN,32),
                 (sqlite3.SQLITE_LIMIT_SQL_LENGTH,4096),(sqlite3.SQLITE_LIMIT_EXPR_DEPTH,20),
                 (sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER,32),(sqlite3.SQLITE_LIMIT_COMPOUND_SELECT,1),
                 (sqlite3.SQLITE_LIMIT_ATTACHED,0)]:
    c.setlimit(key,size)
ops={sqlite3.SQLITE_SELECT}
functions={"count","min","max","length","coalesce"}
def allow(code,a,b,db,origin):
    if code in ops: return sqlite3.SQLITE_OK
    if code==sqlite3.SQLITE_FUNCTION and b in functions: return sqlite3.SQLITE_OK
    if code==sqlite3.SQLITE_READ and a in tables and (b=="" or b in tables[a]) and db in ("main",None):
        return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY
c.set_authorizer(allow)
budget=time.process_time()+0.1
steps=0
stopped=0
def stop():
    global steps, stopped
    steps+=1000
    if time.process_time()>budget: stopped=${timedOut}
    elif steps>250000: stopped=${exhausted}
    return int(stopped!=0)
c.set_progress_handler(stop,1000)
def guard(event,args):
    if event.startswith(("socket.","subprocess.","sqlite3.load_extension","os.")) or event=="open":
        raise ValueError()
sys.addaudithook(guard)
sql=payload["sql"]
tokens=re.findall(r"[A-Za-z_][A-Za-z0-9_]*|[0-9]+|<=|>=|!=|<>|[.,?()=*<>]|\s+|.",sql)
words=[x.lower() for x in tokens if x.strip()]
if not words or words[0]!="select" or words.count("select")!=1 or words.count("join")>4: raise ValueError()
allowed=set("select from join inner on where and or is null as group by order asc desc limit distinct".split())|functions|set(tables)
for cols in tables.values(): allowed.update(cols)
allowed.update(["?","(",")",",","*",".","=","<>","!=","<",">","<=",">="])
# Short aliases only. Parsed engine authorization still applies to every read.
for i,w in enumerate(words):
    if w in allowed or re.fullmatch("[a-z][a-z0-9_]{0,23}",w) and (words[i-1]=="as" or (i+1<len(words) and words[i+1]==".")): continue
    if i and words[i-1]=="limit" and w.isdecimal() and 0<int(w)<=50: continue
    raise ValueError()
try:
    cursor=c.execute(sql,payload["bindings"])
    rows=cursor.fetchmany(51)
except sqlite3.OperationalError:
    if stopped: sys.exit(stopped)
    raise
if len(rows)>50: raise ValueError()
names=[col[0] for col in cursor.description]
if len(set(names))!=len(names): raise ValueError()
output=json.dumps({"columns":names,"rows":rows},allow_nan=False,separators=(",",":"))
if len(output)>16384: raise ValueError()
print(output)
`;
export function query(input: unknown, tables: object) {
  const params = parse(spec, input);
  expect(Buffer.byteLength(params.sql) <= 4096, "QUERY_REJECTED");
  const payload = JSON.stringify({ ...params, schema: columns, tables });
  expect(Buffer.byteLength(payload) <= 4 * 1024 * 1024, "LIMIT");
  const scratch = mkdtempSync(join(tmpdir(), "uc-sql-"));
  try {
    const result = spawnSync("python3", ["-I", "-S", "-c", program], {
      env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
      input: payload,
      encoding: "utf8",
      cwd: scratch,
      timeout: 500,
      maxBuffer: 16385,
      killSignal: "SIGKILL",
    });
    const failure = result.error as NodeJS.ErrnoException | undefined;
    if (failure?.code === "ETIMEDOUT" || result.status === timedOut) throw new Fault("BUSY", "QUERY_TIMEOUT");
    expect(result.status !== exhausted, "LIMIT");
    expect(!failure && !result.signal, "UNAVAILABLE");
    expect(result.status === 0, "QUERY_REJECTED");
    return JSON.parse(result.stdout);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
