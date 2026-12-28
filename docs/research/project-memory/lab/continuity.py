"""A finite SQL contract exercise. No service, user data, secret or model required.
Take only the mock selections and registry values from two real pilot traces.
This is a reducer and prefetch replay, not a live client or an authorization test.
"""

from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import tempfile
from fixture import cards, code, make_db

HERE = Path(__file__).resolve().parent


def compact(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def run(file):
    db = sqlite3.connect(file)
    db.executescript((HERE / "contract.sql").read_text())
    db.execute("insert into vault values(1,'proj','all','owner',1,1,'test','r1')")
    for sid in ("cli1", "cli2", "meter", "owner"):
        db.execute(
            "insert into stream values(?,?,?,?,?,?,?,?,?,1,0)",
            (sid, "demo", "i1", sid, "test", sid, "", "study", "{}"),
        )
    db.commit()
    db.execute("PRAGMA foreign_keys=ON")
    assert db.execute("pragma journal_mode").fetchone() == ("wal",)
    catalog = make_db()
    log = []

    def append(sid, pos, eid, kind, fields, origin=None, deps=(), end=None, abort=False):
        end = pos if end is None else end
        assert pos == end or kind == "gap"
        body = compact(fields) if kind != "gap" else b""
        fp = sha256(compact([sid, pos, end, eid, kind, fields, origin, deps])).digest()
        with db:
            db.execute("begin immediate")
            row = db.execute(
                "select eid,fingerprint from receipt where sid=? and nonce=?", (sid, eid)
            ).fetchone()
            if row:
                if row != (eid, fp):
                    raise ValueError("KEY_REUSED")
                return "replay"
            if db.execute("select next_position from stream where sid=?", (sid,)).fetchone() != (
                pos,
            ):
                raise ValueError("GAP")
            db.execute(
                "insert into receipt(eid,sid,pos,end_pos,nonce,fingerprint,admitted_ms,expires_ms) values(?,?,?,?,?,?,1,5000)",
                (eid, sid, pos, end, eid, fp),
            )
            db.execute("update stream set next_position=? where sid=?", (end + 1, sid))
            if db.execute("select 1 from suppression where target_eid=?", (eid,)).fetchone():
                return "suppressed"
            if kind == "gap":
                assert not deps
            provenance = {
                "reading": "adapter",
                "vote": "report",
                "gap": "control",
                "change": "adapter",
                "claim": "report",
            }[kind]
            meta = (
                eid,
                1,
                None,
                "turn",
                "step",
                None,
                0,
                "shardB",
                kind,
                "exact" if body else "gap",
                provenance,
                origin,
                1,
                "r1",
                "application/json" if body else None,
                len(body),
                sha256(body).digest() if body else None,
                "{}",
            )
            db.execute("insert into event values (" + ",".join("?" for _ in meta) + ")", meta)
            for i in range(0, len(body), 65536):
                db.execute(
                    "insert into chunk values(?,?,?)", (eid, i // 65536, body[i : i + 65536])
                )
            for dep in deps:
                db.execute("insert into edge values(?,?,?)", (eid, "based_on", dep))
            if body:
                docid = db.execute("insert into search_doc(eid) values(?)", (eid,)).lastrowid
                db.execute("insert into terms(rowid,body) values(?,?)", (docid, body.decode()))
            if kind == "change":
                db.execute(
                    "insert or ignore into veto select eid,2,'binding.v1' from event where kind='claim' and scope_ref='shardB'"
                )
            if abort:
                raise ValueError("ABORT")
        return "appended"

    def read(eid):
        row = db.execute("select digest,nbytes from event where eid=?", (eid,)).fetchone()
        if not row or db.execute("select 1 from suppression where target_eid=?", (eid,)).fetchone():
            raise ValueError("UNAVAILABLE")
        body = b"".join(
            x[0] for x in db.execute("select body from chunk where eid=? order by part", (eid,))
        )
        assert (sha256(body).digest(), len(body)) == row
        return body

    def denied(func, expected):
        try:
            func()
        except ValueError as e:
            assert str(e) == expected
        else:
            raise AssertionError("unexpected success")

    def remove(eid):
        with db:
            db.execute("begin immediate")
            targets = db.execute(
                """with recursive blocked(i) as (
                select ? union select edge.source from edge join blocked on edge.target=blocked.i
                where edge.relation='based_on')
                select i from blocked""",
                (eid,),
            ).fetchall()
            for (i,) in targets:
                db.execute("insert or ignore into suppression values(?,2,'expired',3)", (i,))
                db.execute(
                    "delete from terms where rowid in (select docid from search_doc where eid=?)",
                    (i,),
                )
                db.execute("delete from search_doc where eid=?", (i,))
                db.execute("delete from event where eid=?", (i,))
            db.execute("update vault set retention_epoch=retention_epoch+1")

    def eligible(eid):
        if db.execute("select 1 from veto where claim_eid=?", (eid,)).fetchone():
            return None
        rows = db.execute(
            """select e.eid,e.origin_ref from edge g join event e on g.target=e.eid
                            where g.source=? and g.relation='based_on' and e.kind='reading'""",
            (eid,),
        ).fetchall()
        if len(set(o for _, o in rows if o)) < 2:
            return None
        facts = [json.loads(read(i))["value"] for i, _ in rows]
        v = json.loads(read(eid))["value"]
        return v[1] if all(f == v for f in facts) else None

    def step(label, eid, expect):
        hint = eligible(eid)
        assert hint == expect
        pair = [[r[0] for r in cards(catalog, "B", k, hint)] for k in "dt"]
        raw = [[r[0] for r in cards(catalog, "B", k)] for k in "dt"]
        if hint is None:
            assert pair == raw
        if hint:
            assert all(hint in r for r in pair)
        log.append(dict(stage=label, hint=hint, documents=pair[0], operations=pair[1]))

    records = json.loads((HERE / "scored.json").read_text())
    for client, sid in [("claude", "cli1"), ("codex", "cli2")]:
        row = next(r for r in records if r["client"] == client and r["arm"] == "B" and r["valid"])
        selection = next(x for x in row["actions"] if x["tool"] == "dispatch")["args"]["choices"][1]
        value = next(x for x in row["actions"] if x["tool"] == "recall")["result"]["B"][0]
        assert selection == "/".join(code(k, "B", value[1]) for k in "dt")
        assert value == [2, "cedar"]
        append(sid, 1, sid + "-r", "reading", {"value": value}, "registry-B-r2")
        append(sid, 2, sid + "-a", "vote", {"choice": selection}, None, [sid + "-r"])
    old = read("cli1-r")
    append("cli1", 3, "h1", "claim", {"value": value}, None, ["cli1-r", "cli2-r", "cli1-a"])
    step("same source twice", "h1", None)
    denied(lambda: append("meter", 2, "m2", "reading", {}), "GAP")
    denied(
        lambda: append("meter", 1, "m1", "reading", {"value": value}, "meter2", abort=True), "ABORT"
    )
    assert not db.execute("select 1 from receipt where eid='m1'").fetchone()
    append("meter", 1, "m1", "reading", {"value": value}, "meter2")
    assert append("meter", 1, "m1", "reading", {"value": value}, "meter2") == "replay"
    denied(
        lambda: append("meter", 1, "m1", "reading", {"value": [2, "elm"]}, "meter2"), "KEY_REUSED"
    )
    append("cli1", 4, "h2", "claim", {"value": value}, None, ["cli1-r", "m1"])
    step("new independent measurement", "h2", "cedar")
    append("owner", 1, "cut", "change", {"value": [3, "birch"]}, "registry-B-r3")
    step("superseding measurement", "h2", None)
    remove("cut")
    step("expired counterexample", "h2", None)
    assert read("cli1-r") == old
    for pos, label, src in [(2, "m2", "meter3"), (3, "m3", "registry-B-r3")]:
        append("meter", pos, label, "reading", {"value": [3, "birch"]}, src)
    append("cli2", 3, "h3", "claim", {"value": [3, "birch"]}, None, ["m2", "m3"])
    step("fresh validation", "h3", "birch")
    remove("m2")
    denied(lambda: read("h3"), "UNAVAILABLE")
    step("support removed", "h3", None)
    remove("late")
    assert append("meter", 4, "late", "reading", {"value": "withheld"}) == "suppressed"
    assert not db.execute("select rowid from terms where terms match 'withheld'").fetchall()
    append("meter", 5, "gap", "gap", {}, end=8)
    long = {"value": "x" * 65525 + "🌒" + "y" * 6}
    append("meter", 9, "span", "reading", long, "sourceX")
    assert read("span")[65534:65539] == compact(long)[65534:65539]
    assert db.execute("select count(*) from chunk where eid='span'").fetchone() == (2,)
    assert db.execute("pragma foreign_key_check").fetchall() == []
    assert db.execute("pragma integrity_check").fetchone() == ("ok",)
    db.close()
    catalog.close()
    with closing(sqlite3.connect(file)) as c:
        assert c.execute("select claim_eid from veto where claim_eid='h2'").fetchone() == ("h2",)
        assert c.execute("select next_position from stream where sid='meter'").fetchone() == (10,)
    return log


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as d:
        print(json.dumps(run(Path(d) / "test.sqlite"), indent=2))
