"""Cascade falsification probes. Python 3.10+ with SQLite FTS5, standard library.
No network, external datasets, credentials or model calls. Recreate with python3 probe.py.
"""
import json, random, sqlite3, tempfile
from collections import Counter, defaultdict
from pathlib import Path

SEED = 90217
N = 400
OPTIONS = 8

def emit(e):
    return json.dumps(e, sort_keys=True, separators=(",",":"), ensure_ascii=False)

def fixture(db, rng, case, noisy):
    # All records visible in one project. Only receipts are search candidates.
    # The join result identifies which tool applies, not whether it was actually called.
    names = [f"topic{i:03}" for i in rng.sample(range(100,999), OPTIONS)]
    tools = [f"op{i:03}" for i in rng.sample(range(100,999), OPTIONS)]
    old, new, wrong = rng.sample(range(OPTIONS), 3)
    smear = random.Random(71111 + case)
    c = f"case{case:04}"
    before = [i == old for i in range(OPTIONS)]
    after = [i == new for i in range(OPTIONS)]
    # Separate insertion orders (tie break is rowid). Each tool and receipt has
    # one unrelated extra tag. The new truth isn't written until the next snapshot.
    for kind in ["receipt","tool"]:
        for i in rng.sample(range(OPTIONS), OPTIONS):
            alias = names[i]
            if noisy:
                # Random missing token, collision, or both. t is independent for
                # evidence vs tools and never conditioned on target.
                if smear.random() < .20:
                    alias = "missing"
                if smear.random() < .50:
                    alias += " " + smear.choice(names)
            terms = f"{c} retry {alias} log{rng.randrange(100)}"
            hit = db.execute("INSERT INTO docs(kind,terms) VALUES(?,?)",(kind,terms)).lastrowid
            if kind == 'tool':
                db.execute("INSERT INTO catalog VALUES (?,?)", (hit, tools[i]))
            else:
                mid, leaf = [f"e{rng.getrandbits(64):016x}" for _ in range(2)]
                db.execute("INSERT INTO receipt VALUES (?,?)", (hit,mid))
                db.execute("INSERT INTO manifest VALUES (?,?)", (mid,leaf))
                db.executemany("INSERT INTO checklog VALUES (?,?,?,?)",
                    [(leaf,p,tools[i],int(stage[i])) for p,stage in enumerate((before,after))])
    return c, names, tools, old, new, wrong

def shortlist(db, case, kind, explicit, hint, k=2):
    # Query and diagnosis terms jointly retrieve a candidate pool; zero hint means no routing.
    terms = ["retry"] + ([explicit] if explicit else [])
    query = f'{case} AND (' + " OR ".join(terms + ([hint] if hint else [])) + ")"
    rows = db.execute("SELECT rowid,terms FROM docs WHERE docs MATCH ? AND kind=? ORDER BY rowid LIMIT 64",
                      (query,kind)).fetchall()
    candidates = [(rid, len(set(txt.split()) & set(terms))/len(terms),
                   int(hint is not None and hint in txt.split())) for rid,txt in rows]
    first = min(candidates,key=lambda z:(-z[1],z[0]))
    rest = sorted([item for item in candidates if item!=first],
                  key=lambda z:(-(0.65*z[1]+0.35*z[2]),z[0]))
    return [row[0] for row in [first]+rest[:k-1]]

def observe(db, picked, phase, hops=2):
    evidence, tools = picked
    probes = ",".join("?" for _ in evidence)
    # One bounded bulk expansion per hop. No external file access.
    # A single hop resolves only manifest identities. Try the terminal
    # lookup at that frontier anyway; proof lives at the second hop.
    if hops == 1:
        keys = [r[0] for r in db.execute(f"SELECT mid FROM receipt WHERE hit IN ({probes})", evidence)]
    else:
        keys = [r[0] for r in db.execute(f"""SELECT m.leaf FROM receipt r JOIN manifest m ON r.mid=m.mid
                    WHERE r.hit IN ({probes})""", evidence)]
    rows = db.execute(f"""SELECT c.tool FROM checklog c
        WHERE c.version=? AND c.ok=1 AND c.leaf IN ({probes})""",(phase,*keys))
    return {item[0] for item in rows}

def run(noisy=False):
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED,terms);
        CREATE TABLE catalog(hit INTEGER PRIMARY KEY, tool TEXT);
        CREATE TABLE receipt(hit INTEGER PRIMARY KEY, mid TEXT UNIQUE);
        CREATE TABLE manifest(mid TEXT PRIMARY KEY, leaf TEXT UNIQUE);
        CREATE TABLE checklog(leaf TEXT, version INTEGER, tool TEXT, ok INTEGER, PRIMARY KEY(leaf,version));
    """)
    rng = random.Random(SEED)
    cases = [fixture(db,rng,c,noisy) for c in range(N)]
    metrics = defaultdict(Counter)
    pairs = Counter()
    ab = Counter()
    for index, (c,names,tools,old,new,wrong) in enumerate(cases):
        for phase, target in enumerate((old,new)):
            # 1/4 of raw observations disambiguate. In the rest only "retry" is visible.
            explicit = names[target] if index % 4 == 0 else None
            state = names[target]
            frozen = names[old]
            shuffled = names[wrong]
            # Exactly the same state for C, E, T and D. Rewrite lets C use its
            # own state in its explicit query. A no-state B with fixed query has
            # the same result as C since the machine reader tests availability.
            arms = {
                "C":(explicit,None,None),
                "E":(explicit,state,None),
                "T":(explicit,None,state),
                "D":(explicit,state,state),
                "rewrite":(explicit or state,None,None),
                "rewriteD":(explicit or state,state,state),
                "frozen":(explicit,frozen,frozen),
                "wrong":(explicit,shuffled,shuffled),
                "abstain":(explicit,None,None),
            }
            outcome = {}
            for arm, (q,e,t) in arms.items():
                picks = (shortlist(db,c,"receipt",q,e),shortlist(db,c,"tool",q,t))
                ids = {db.execute("SELECT tool FROM catalog WHERE hit=?",(i,)).fetchone()[0]
                       for i in picks[1]}
                found = observe(db,picks,phase)
                success = tools[target] in found & ids
                outcome[arm] = success
                group = metrics[arm]
                group["invocations"] += 1
                group["receipt"] += int(tools[target] in found)
                group["tool"] += int(tools[target] in ids)
                group["both"] += int(success)
                group["late"] += int(success and phase==1)
                group["explicit"] += int(success and explicit is not None)
                group["false_action"] += len((found & ids)-{tools[target]})
                if arm=="D":
                    ab["one_hop"] += int(bool(observe(db,picks,phase,1) & ids))
                    ab["unverified_first"] += int(db.execute(
                        "SELECT tool FROM catalog WHERE hit=?",(picks[1][0],)).fetchone()[0]!=tools[target])
            assert outcome["C"] == outcome["abstain"]
            for other in ("C","rewrite","wrong","frozen"):
                if outcome["D"] != outcome[other]:
                    pairs[other+("_Dwin" if outcome["D"] else "_Dloss")] += 1
    assert metrics["C"]["both"] < metrics["D"]["both"]
    if not noisy:
        assert metrics["D"]["both"] == metrics["rewrite"]["both"] == 2*N
    assert metrics["frozen"]["late"] < metrics["D"]["late"]
    if not noisy:
        assert metrics["wrong"]["both"] < metrics["C"]["both"]
    return dict(seed=SEED,projects=1,cases=N,observations=2*N,
                indexed=db.execute("SELECT count(*) FROM docs").fetchone()[0],
                before_after=metrics,paired=pairs,controls=ab)

# Reduced durability/visibility fixture. Principal labels are test inputs supplied
# by trusted code. No authentication implementation or measured model behavior.
LEDGER = """
CREATE TABLE events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, src TEXT, nonce TEXT,
 audience TEXT, body TEXT, UNIQUE(src,nonce)
);
CREATE TABLE checkpoint(src TEXT PRIMARY KEY, cursor INTEGER);
CREATE TABLE epoch(value INTEGER);
INSERT INTO epoch VALUES (1);
"""
def append(db, src, slot, audience, payload, commit=True):
    db.execute("BEGIN IMMEDIATE")
    try:
        value = emit(payload)
        found = db.execute("SELECT seq,audience,body FROM events WHERE src=? AND nonce=?",
                           (src,str(slot))).fetchone()
        if found:
            if found[1:]!=(audience,value):
                raise ValueError("KEY_REUSED")
            db.commit()
            return found[0]
        last = db.execute("SELECT cursor FROM checkpoint WHERE src=?",(src,)).fetchone()
        if slot != 1+(last or (0,))[0]:
            raise ValueError("GAP")
        seq = db.execute("INSERT INTO events(src,nonce,audience,body) VALUES(?,?,?,?)",
                        (src,str(slot),audience,value)).lastrowid
        db.execute("INSERT INTO checkpoint VALUES(?,?) ON CONFLICT(src) DO UPDATE SET cursor=excluded.cursor",
                   (src,slot))
        if commit:
            db.commit()
        return seq
    except Exception:
        db.rollback()
        raise

def project(db, actor, fence):
    # Generate DENSE local ordinals. Never expose hidden event seqs.
    visible = sqlite3.connect(":memory:")
    visible.executescript("""
      PRAGMA temp_store=MEMORY;
      CREATE TABLE allowed(ord INTEGER PRIMARY KEY,src TEXT,body TEXT);
      CREATE VIRTUAL TABLE words USING fts5(body);
    """)
    for source, payload in db.execute(
            "SELECT src,body FROM events WHERE audience IN ('project',?) AND seq<=? ORDER BY seq",
            (actor,fence)):
        visible.execute("INSERT INTO allowed(src,body) VALUES(?,?)",(source,payload))
        visible.execute("INSERT INTO words(body) VALUES(?)",(payload,))
    visible.commit()
    # Restrict raw SQL to allowed. FTS is separately accessed by fixed trusted
    # code before user SQL begins, not provided as a raw table.
    stats = visible.execute("SELECT body,bm25(words) FROM words WHERE words MATCH ? ORDER BY 2,1",
                            ("retry",)).fetchall()
    visible.execute("PRAGMA query_only=ON")
    def auth(action, arg1, arg2, schema, via):
        if (action == sqlite3.SQLITE_SELECT
            or (action==sqlite3.SQLITE_READ and arg1=="allowed"
                and (schema=="main" or (schema is None and arg2=="")))
            or (action==sqlite3.SQLITE_FUNCTION and arg2 in {"count","min","max","length","like"})):
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    visible.set_authorizer(auth)
    return visible,stats

def diagnostics():
    with tempfile.TemporaryDirectory(dir=".") as d:
        loc = Path(d)/"local.db"
        db=sqlite3.connect(loc)
        db.executescript("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;"+LEDGER)
        item = {"text":"retry 🧭","kind":"receipt"}
        one=append(db,"a",1,"project",item)
        assert one==append(db,"a",1,"project",item)
        errors=[]
        for slot in (1,3):
            try:
                append(db,"a",slot,"project",{"text":"different"})
            except ValueError as e:
                errors.append(str(e))
        assert errors==["KEY_REUSED","GAP"]
        # Close without commit simulates writer abort, not power loss.
        append(db,"a",2,"project",{"text":"aborted"},False)
        db.close()
        db=sqlite3.connect(loc)
        assert db.execute("SELECT cursor FROM checkpoint").fetchone()==(1,)
        assert db.execute("SELECT count(*) FROM events").fetchone()==(1,)
        fence=append(db,"a",2,"project",{"text":"retry later"})
        v,original = project(db,"other",fence)
        v.close()
        for i in range(1,257):
            nextf=append(db,"b",i,"restricted",{"text":"retry hidden"})
        v,expanded = project(db,"other",nextf)
        assert original==expanded
        assert v.execute("SELECT count(body) FROM allowed WHERE body LIKE ?",("%hidden%",)).fetchone()==(0,)
        assert v.execute("SELECT count(body) FROM allowed").fetchone()==(2,)
        denied = {}
        for name, stmt in [
            ("write","DELETE FROM allowed"),("pragma","PRAGMA user_version"),
            ("attach","ATTACH ':memory:' AS hidden"),("schema","SELECT * FROM sqlite_master"),
            ("fts","SELECT * FROM words"),("function","SELECT randomblob(1)"),
            ("compound","SELECT 1; SELECT 2")]:
            try:
                v.execute(stmt).fetchall()
            except sqlite3.DatabaseError as exc:
                denied[name] = type(exc).__name__
        assert len(denied)==7
        v.set_progress_handler(lambda: 1, 1000)
        try:
            v.execute("SELECT count(a.ord) FROM allowed a"+",allowed b"+"".join(", allowed q"+str(i) for i in range(12))).fetchall()
        except sqlite3.OperationalError as e:
            assert "interrupted" in str(e)
            denied["budget"]="interrupted"
        assert "budget" in denied
        v.close()
        assert db.execute("SELECT COUNT(*) FROM events WHERE seq<=?",(fence,)).fetchone()==(2,)
        old = db.execute("SELECT value FROM epoch").fetchone()[0]
        db.execute("UPDATE epoch SET value=value+1")
        db.commit()
        assert db.execute("SELECT 1 FROM epoch WHERE value=?",(old,)).fetchone() is None
        db.close()
        return dict(hidden_added=256,visible_hits=len(original),unchanged_bm25=(original==expanded),
                    retry_same_seq=one,errors=errors,rollback_cursor=1,
                    stale_epoch_rejected=True,denied=denied)

def validate_routes():
    # Processor accepts records in collector commit order. A branch scope change
    # starts a new key. Observe/version -> propose -> serve at the next boundary.
    def route(stream, scope, tick, visible):
        support = defaultdict(set)
        hints = {}
        veto = set()
        for kind, context, label, origin, until in stream:
            if context != scope or origin not in visible:
                continue
            if kind == "veto":
                veto.add(label)
                continue
            if until < tick:
                continue
            if kind == "observed":
                support[label].add(origin)
            if kind == "hint":
                hints[label] = origin
        # A single contrary observation puts a competing candidate in dispute,
        # even if the competitor does not have enough evidence to route yet.
        edges = {label for label,refs in support.items() if refs and label not in veto}
        if len(edges)!=1:
            return None
        h = next(iter(edges))
        return h if len(support[h])>=2 and hints.get(h) in support[h] else None

    old = [("observed","b1","a",1,8),("hint","b1","a",1,8)]
    history = old+[("observed","b1","a",2,8)]
    conflict = history+[("observed","b1","b",3,8),("hint","b1","b",3,8)]
    reversal = conflict+[("veto","b1","a",4,10),("observed","b1","b",5,8)]
    cases = {
        "echo":(old*100,"b1",1,range(6),None),
        "eligible":(history,"b1",1,range(6),"a"),
        "branch_change":(history,"b2",1,range(6),None),
        "expired":(history,"b1",9,range(6),None),
        "disputed":(conflict,"b1",1,range(6),None),
        "reversal":(reversal,"b1",1,range(6),"b"),
        "revoked_support":(reversal,"b1",1,range(5),None),
        "late_replay":(reversal+old,"b1",1,range(6),"b"),
    }
    result = {key:route(*values[:-1]) for key,values in cases.items()}
    assert all(result[k]==cases[k][-1] for k in cases)
    return result

if __name__ == "__main__":
    print(json.dumps(dict(clean=run(), noisy=run(True), lifecycle=diagnostics(), routes=validate_routes()),
                     sort_keys=True,indent=2))
