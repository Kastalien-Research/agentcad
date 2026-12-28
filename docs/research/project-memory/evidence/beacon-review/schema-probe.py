"""Synthetic functional checks on the exact schema block of the frozen Beacon proposal."""
from hashlib import sha256
import json,sqlite3,sys
from pathlib import Path
source=Path(sys.argv[1]).read_bytes()
assert sha256(source).hexdigest()=="99f30f735e3a46d75406514aac596e3e31975877fdd613bf0f2dcecd9cd9fb62"
ddl=source.decode().split("\n```sql\n",1)[1].split("\n```",1)[0]
def database():
    db=sqlite3.connect(":memory:",isolation_level=None)
    db.executescript(ddl)
    for who in ("A","B","J"):
        db.execute("INSERT INTO principal(principal_id,role,token_digest,created_at) VALUES (?, 'writer', ?, 't')",(who,who.encode()))
        db.execute("INSERT INTO capture_session(session_key,principal_id,host,host_session_id,capture_manifest,opened_at) VALUES (?,?,'test',?,'{}','t')",(who,who,who))
    db.execute("INSERT INTO principal(principal_id,role,token_digest,created_at) VALUES ('O','operator',x'00','t')")
    return db
def append(db,sess,ix,kind,visibility="project",body="item",refs=(),task="task"):
    seq=db.execute("SELECT coalesce(max(seq),0)+1 FROM event").fetchone()[0]
    cls={"belief":"reported","result":"observed","journal":"imported"}[kind]
    db.execute("INSERT INTO event(seq,session_key,client_seq,kind,evidence_class,visibility,task_ref,occurred_at,received_at,request_mac) VALUES (?,?,?,?,?,?,?,'t','t',x'00')",(seq,sess,ix,kind,cls,visibility,task))
    db.execute("INSERT INTO content VALUES (?,'text/plain',?,?)",(seq,body,len(body)))
    for rel,to in refs: db.execute("INSERT INTO event_ref VALUES (?,?,?)",(seq,rel,to))
    return seq
def purge(db,seq):
    db.execute("INSERT INTO purge VALUES (?,'retention','O','t')",(seq,))
def states(db):
    return list(db.execute("SELECT seq,live_roots,status FROM belief_state WHERE session_key='A' ORDER BY seq"))
def seed():
    db=database()
    append(db,"A",1,"result",body="evidence")
    append(db,"A",2,"belief",body="first",refs=[("supports",1)])
    append(db,"A",3,"belief",body="copy",refs=[("supports",2)])
    return db
def visible(db):
    return list(db.execute("SELECT e.seq,e.kind,c.body FROM event e LEFT JOIN content c USING(seq) WHERE e.visibility='project' OR e.session_key='A' ORDER BY e.seq"))
def private_effect(rel):
    db=seed()
    before=states(db)
    vis=visible(db)
    append(db,"B",1,"belief",visibility="session",body="restricted",refs=[(rel,2)])
    assert vis==visible(db)
    after=states(db)
    assert after!=before
    return {"visible_rows_unchanged":True,"before":before,"after":after}
results={"sqlite":sqlite3.sqlite_version}
for rel in ("contradicts","supersedes"):
    results["hidden_"+rel]=private_effect(rel)
db=seed()
append(db,"B",1,"belief",refs=[("contradicts",2)])
results["public_contradiction"]=states(db)
assert all(status=="contested" for _,_,status in states(db))
db=seed()
append(db,"A",4,"belief",refs=[("supersedes",2),("supports",1)])
results["same_owner_supersession"]=states(db)
assert states(db)[1][-1]=="active"
for id in [1,2]:
    db=seed()
    purge(db,id)
    results["purge_"+str(id)]={"visible":visible(db),"states":states(db)}
    if id==1: assert all(status=="unsupported" for _,_,status in states(db))
    else: assert all(status=="active" for _,_,status in states(db))
db=seed()
append(db,"B",1,"result",visibility="session",body="restricted")
db.execute("BEGIN IMMEDIATE")
try:
    append(db,"A",4,"belief",refs=[("supports",4)])
except sqlite3.IntegrityError as e:
    results["less_visible_reference"]={"error":str(e),"partial_item_in_open_transaction":bool(db.execute("SELECT COUNT(*) FROM event WHERE seq=5").fetchone()[0])}
else: raise AssertionError()
db.execute("ROLLBACK")
assert db.execute("SELECT COUNT(*) FROM event").fetchone()[0]==4
append(db,"A",4,"belief",visibility="session",refs=[("supports",4)])
results["different_session_private_endpoint"]={"reference_accepted":True,"owner_A_states":states(db)}
db=database()
append(db,"J",59,"journal")
append(db,"J",60,"journal")
append(db,"A",1,"result")
append(db,"A",3,"result")
for name,final in [("J",60),("A",2)]:
    seqs=[r[0] for r in db.execute("SELECT client_seq FROM event WHERE session_key=? ORDER BY client_seq",(name,))]
    sample="complete" if len(seqs)==final else "missing "+str(final-len(seqs))
    results["appendix_coverage_"+name]={"seqs":seqs,"final":final,"appendix_E1":sample}
db=seed()
old=sqlite3.connect(":memory:",isolation_level=None)
db.backup(old)
purge(db,1)
results["old_backup"]={"after_purge":states(db),"restored_without_external_purge_log":states(old)}
assert states(db)!=states(old)
db=seed()
old=sqlite3.connect(":memory:",isolation_level=None)
db.backup(old)
x=append(db,"B",1,"result",body="old")
y=append(old,"B",2,"result",body="replacement")
assert x==y
results["epochless_address"]={"uri":"memory:project:"+str(x),"old":visible(db)[-1],"restored":visible(old)[-1]}
print(json.dumps(results,indent=2))
