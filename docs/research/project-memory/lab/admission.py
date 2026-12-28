"""Small admission and recovery model. Replace all fake keys and counters in production.
SQLite checks atomic intake and exact rows. An external in-memory object plays the
part of an independently durable deletion authority. It is deliberately NOT durable.
"""

from hashlib import sha256
import hmac
from pathlib import Path
import sqlite3
import json
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent


def pseudonym(origin):
    # Fixture origin labels are unique upstream receipt identities.
    return hmac.digest(b"fictional-tag", origin.encode(), "sha256")


class External:
    def __init__(self):
        self.serial = 1
        self.blocked = set()
        self.writer = 1

    def revoke(self, origin):
        self.serial += 1
        self.blocked.add(pseudonym(origin))


def fixture(db):
    db.executescript((HERE / "contract.sql").read_text())
    db.execute("insert into vault values(1,'demo','all','authority',1,1,'fixture','v1')")
    db.execute("insert into recovery values(1,'i1',1,1,1)")
    for sid in "abc":
        db.execute(
            "insert into stream values(?,?,?,?,?,?,?,?,?,1,0)",
            (sid, "issuer", sid, "owner", "test", sid, "", "stub", "{}"),
        )
    db.execute("insert into importer values('hub','stable',58,58,'initial',1,101)")
    db.commit()


def ready(db, ext, inc, fence):
    actual = db.execute(
        "select vault_incarnation,authority_serial,writer_fence,serving from recovery"
    ).fetchone()
    return actual == (inc, ext.serial, fence, 1) and ext.writer == fence


def reconcile(db, ext, inc, fence):
    # Serialize read, import and recovery for this particular example.
    assert fence == ext.writer
    with db:
        db.execute("begin immediate")
        for tag in ext.blocked:
            db.execute("insert or ignore into deny_source values(?,?)", (tag, ext.serial))
            row = db.execute("select eid from source_map where source_tag=?", (tag,)).fetchone()
            if row:
                db.execute(
                    "insert or ignore into suppression values(?,?,'revoked',2)",
                    (row[0], ext.serial),
                )
                db.execute("update receipt set fingerprint=null where eid=?", row)
                db.execute(
                    "delete from terms where rowid in(select docid from search_doc where eid=?)",
                    row,
                )
                db.execute("delete from search_doc where eid=?", row)
                db.execute("delete from event where eid=?", row)
        db.execute(
            "update recovery set vault_incarnation=?, authority_serial=?, writer_fence=?, serving=1",
            (inc, ext.serial, fence),
        )
        db.execute("update importer set lease_fence=?", (fence,))


def ingest(db, ext, inc, fence, sid, pos, native, eid, body, seq=None, abort=False):
    with db:
        db.execute("begin immediate")
        if not ready(db, ext, inc, fence):
            return "FENCED"
        if seq is not None:
            ack = db.execute(
                "select through_sequence from importer where binding=? and lease_fence=? and lease_until_ms>?",
                ("hub", fence, 2),
            ).fetchone()
            if ack != (seq - 1,):
                return "GAP"
        tag = pseudonym(native)
        old = db.execute(
            "select m.eid,r.fingerprint from source_map m join receipt r using(eid) where source_tag=?",
            (tag,),
        ).fetchone()
        if db.execute("select next_position from stream where sid=?", (sid,)).fetchone() != (pos,):
            return "GAP"
        suppressed = (
            db.execute("select 1 from deny_source where source_tag=?", (tag,)).fetchone()
            or db.execute(
                "select 1 from deny_position where sid=? and pos=?", (sid, pos)
            ).fetchone()
            or db.execute("select 1 from suppression where target_eid=?", (eid,)).fetchone()
        )
        if suppressed:
            extant = db.execute("select 1 from deny_source where source_tag=?", (tag,)).fetchone()
            if not extant:
                return "NEEDS_SOURCE_FENCE"
        raw = body.encode()
        fp = (
            None
            if suppressed
            else hmac.digest(b"fake-event", native.encode() + b"\0" + raw, "sha256")
        )
        if old and not suppressed:
            return "SOURCE_REPLAY" if old[1] == fp else "SOURCE_CHANGED"
        db.execute(
            "insert into receipt(eid,sid,pos,end_pos,nonce,fingerprint,admitted_ms,expires_ms) values(?,?,?,?,?,?,1,5000)",
            (eid, sid, pos, pos, eid, fp),
        )
        if not old:
            db.execute("insert into source_map values(?,?)", (tag, eid))
        if suppressed:
            db.execute(
                "insert or ignore into suppression values(?,?,'withdrawn',2)", (eid, ext.serial)
            )
        else:
            db.execute(
                """insert into event values(?,1,1,null,null,null,0,'sample','observation','exact','adapter',null,1,'r1','text/plain',?,?,'{}')""",
                (eid, len(raw), sha256(raw).digest()),
            )
            db.execute("insert into chunk values(?,0,?)", (eid, raw))
            ix = db.execute("insert into search_doc(eid) values(?)", (eid,)).lastrowid
            db.execute("insert into terms(rowid,body) values(?,?)", (ix, body))
        db.execute("update stream set next_position=? where sid=?", (pos + 1, sid))
        db.execute(
            "insert into coverage values(?,?,?,?)",
            (sid, pos, pos, "gap" if suppressed else "observed"),
        )
        if seq is not None:
            db.execute(
                "update importer set through_sequence=?,checkpoint='synthetic' where binding='hub'",
                (seq,),
            )
        if abort:
            raise RuntimeError("rollback")
    return "WITHHELD" if suppressed else "NEW"


def check(path):
    ext = External()
    db = sqlite3.connect(path)
    fixture(db)

    def do(*args, **kw):
        return ingest(db, ext, "i1", 1, *args, **kw)

    assert do("a", 1, "x", "a1", "azure", 60) == "GAP"
    try:
        do("a", 1, "x", "a1", "azure", 59, True)
    except RuntimeError as e:
        assert str(e) == "rollback"
    else:
        raise AssertionError()
    assert db.execute("select count(*) from receipt").fetchone() == (0,)
    assert db.execute("select through_sequence from importer").fetchone() == (58,)
    assert do("a", 1, "x", "a1", "azure", 59) == "NEW"
    assert do("b", 1, "x", "b1", "azure") == "SOURCE_REPLAY"
    assert do("b", 1, "x", "b1", "changed") == "SOURCE_CHANGED"
    backup = sqlite3.connect(":memory:")
    db.backup(backup)
    ext.revoke("x")
    assert not ready(db, ext, "i1", 1)
    reconcile(db, ext, "i1", 1)
    assert do("b", 1, "x", "b1", "azure") == "WITHHELD"
    with db:
        db.execute("insert into deny_position values('a',2,3)")
    assert do("a", 2, "y", "a2", "cobalt", 60) == "NEEDS_SOURCE_FENCE"
    ext.revoke("y")
    reconcile(db, ext, "i1", 1)
    assert do("a", 2, "y", "a2", "cobalt", 60) == "WITHHELD"
    assert db.execute("select through_sequence from importer").fetchone() == (60,)
    assert db.execute("select count(*) from receipt where fingerprint is null").fetchone() == (3,)
    assert db.execute(
        "select count(*) from terms where terms match 'azure OR cobalt'"
    ).fetchone() == (0,)
    assert backup.execute("select count(*) from event").fetchone() == (1,)
    # Opening a backup does not copy connection-level foreign_keys.
    bad = sqlite3.connect(":memory:")
    backup.backup(bad)
    bad.execute("pragma foreign_keys=off")
    with bad:
        bad.execute("delete from event")
    orphans = bad.execute("select count(*) from chunk").fetchone()[0]
    assert orphans == 1 and bad.execute("pragma foreign_key_check").fetchall()
    bad.close()
    backup.executescript(
        "pragma foreign_keys=on; pragma secure_delete=on; pragma trusted_schema=off;"
    )
    assert backup.execute("pragma foreign_keys").fetchone() == (1,)
    ext.writer += 1
    assert not ready(backup, ext, "i1", 1)
    reconcile(backup, ext, "i2", 2)
    assert not ready(backup, ext, "i1", 2)
    assert not ready(db, ext, "i1", 1)
    assert ready(backup, ext, "i2", 2)
    for pos, native in enumerate(["x", "y"], 1):
        assert (
            ingest(backup, ext, "i2", 2, "c", pos, native, "new-" + native, "azure") == "WITHHELD"
        )
    assert backup.execute("select count(*) from event").fetchone() == (0,)
    assert backup.execute("select count(*) from chunk").fetchone() == (0,)
    assert backup.execute(
        "select count(*) from terms where terms match 'azure OR cobalt'"
    ).fetchone() == (0,)
    for c in (db, backup):
        assert not c.execute("pragma foreign_key_check").fetchall()
        assert c.execute("pragma integrity_check").fetchone() == ("ok",)
        c.close()
    return dict(
        start_after=58,
        after_rollback=58,
        after_accept=59,
        after_withheld=60,
        orphans_without_foreign_keys=orphans,
        visible_in_backup_before_barrier=1,
        visible_after_barrier_and_reimports=0,
        old_incarnation_blocked=True,
        stale_writer_blocked=True,
        changed_retry_blocked=True,
    )


if __name__ == "__main__":
    with TemporaryDirectory() as d:
        print(json.dumps(check(Path(d) / "test.sqlite"), indent=2))
