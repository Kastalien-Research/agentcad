"""Small file-backed SQLite process-termination trial over §4 with synthetic items."""
import os, sys, tempfile, json, subprocess, sqlite3, hashlib, hmac
from pathlib import Path
spec=Path(sys.argv[1]).read_bytes()
assert hashlib.sha256(spec).hexdigest()=="99f30f735e3a46d75406514aac596e3e31975877fdd613bf0f2dcecd9cd9fb62"
ddl=spec.decode().split("\n```sql\n",1)[1].split("\n```",1)[0]
def open_db(path):
    db=sqlite3.connect(path,isolation_level=None)
    db.executescript(ddl.split("CREATE TABLE ledger_meta",1)[0])
    return db
def trial(db,ix,body,exit_at=None):
    item=json.dumps(["A",ix,body],separators=(",",":")).encode()
    tag=hmac.digest(b"disposable-test-only",item,"sha256")
    db.execute("BEGIN IMMEDIATE")
    prior=db.execute("SELECT seq,request_mac FROM event WHERE session_key='A' AND client_seq=?",(ix,)).fetchone()
    if prior:
        reply="replay" if prior[1]==tag else "conflict"
        if reply=="conflict":
            db.execute("INSERT INTO quarantine VALUES ('t','A',?,'IDEMPOTENCY_KEY_REUSED')",(ix,))
    else:
        seq=db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM event").fetchone()[0]
        db.execute("INSERT INTO event(seq,session_key,client_seq,kind,evidence_class,visibility,occurred_at,received_at,request_mac) VALUES (?,'A',?,'result','observed','project','t','t',?)",(seq,ix,tag))
        db.execute("INSERT INTO content VALUES (?,'text/plain',?,?)",(seq,body,len(body)))
        reply="accepted"
    if exit_at=="before": os._exit(20)
    db.execute("COMMIT")
    if exit_at=="after": os._exit(21)
    return reply
if len(sys.argv)>2:
    trial(open_db(sys.argv[2]),int(sys.argv[3]),"sample",sys.argv[4])
    raise AssertionError()
with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as td:
    path=Path(td)/"sample.sqlite"
    db=open_db(path)
    db.executescript(ddl)
    assert db.execute("PRAGMA journal_mode").fetchone()[0]=="wal"
    db.execute("INSERT INTO principal(principal_id,role,token_digest,created_at) VALUES ('A','writer',x'01','t')")
    db.execute("INSERT INTO capture_session(session_key,principal_id,host,host_session_id,capture_manifest,opened_at) VALUES ('A','A','test','A','{}','t')")
    db.close()
    observations=[]
    for ix,phase in [(1,"before"),(3,"after"),(2,"after")]:
        child=subprocess.run([sys.executable,__file__,sys.argv[1],path,str(ix),phase],check=False)
        assert child.returncode=={"before":20,"after":21}[phase]
        db=open_db(path)
        pre_retry=db.execute("SELECT count(*) FROM event WHERE client_seq=?",(ix,)).fetchone()[0]
        status=trial(db,ix,"sample")
        assert pre_retry==int(phase=="after") and status==("accepted" if phase=="before" else "replay")
        observations.append([ix,phase,pre_retry,status])
        db.close()
    db=open_db(path)
    status=trial(db,1,"changed")
    assert status=="conflict"
    rows=db.execute("SELECT seq,client_seq,body FROM event JOIN content USING(seq) ORDER BY seq").fetchall()
    assert rows==[(1,1,"sample"),(2,3,"sample"),(3,2,"sample")]
    check=db.execute("PRAGMA integrity_check").fetchone()[0]
    assert check=="ok"
    db.close()
    print(json.dumps({"sqlite":sqlite3.sqlite_version,"journal_mode":"wal","before_and_after_commit":[*observations],"changed_retry":status,"central_rows":rows,"integrity":check},indent=2))
