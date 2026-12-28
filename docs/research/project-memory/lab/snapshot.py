"""Finite read-surface checks. A new, synthetic in-memory SQLite database per query.
Illustrates engine authorization and policy cut checks only. No OS process sandbox.
Never execute arbitrary input with this example.
"""

import json
import sqlite3 as s
from contextlib import closing

PUBLIC = [
    ("e1", "t1", "fact", 1, "azure"),
    ("e2", "t1", "fact", 2, "cobalt"),
    ("e3", "t2", "report", 3, "seen"),
    ("e4", "t3", "report", 4, "copy"),
]
EDGES = [("e3", "based_on", "e1"), ("e4", "based_on", "e3")]
PRIVATE = [("n" + str(i), "x", "report", i + 5, "azure") for i in range(90)]
COLUMNS = {
    "events": {"ref", "turn_ref", "kind", "ordinal", "text"},
    "links": {"source", "relation", "target"},
}
SAFE = {"count", "min", "max", "length", "coalesce"}


class No(Exception):
    pass


def authorizer(action, a, b, name, trigger):
    if trigger is not None:
        return s.SQLITE_DENY
    if action == s.SQLITE_SELECT:
        return s.SQLITE_OK
    if action == s.SQLITE_READ and name == "main" and a in COLUMNS and (not b or b in COLUMNS[a]):
        return s.SQLITE_OK
    if action == s.SQLITE_FUNCTION and b in SAFE:
        return s.SQLITE_OK
    return s.SQLITE_DENY


def restricted(records, edges, sql, args=(), changed=False):
    with closing(s.connect(":memory:", cached_statements=0)) as db:
        db.executescript(
            """pragma trusted_schema=off; pragma temp_store=memory;
            create table events(ref text primary key,turn_ref text,kind text,ordinal integer,text text) without rowid;
            create table links(source text,relation text,target text,primary key(source,relation,target)) without rowid;"""
        )
        db.executemany("insert into events values(?,?,?,?,?)", records)
        db.executemany("insert into links values(?,?,?)", edges)
        db.commit()
        db.execute("pragma query_only=on")
        for lim, n in (
            (s.SQLITE_LIMIT_SQL_LENGTH, 4096),
            (s.SQLITE_LIMIT_LENGTH, 65536),
            (s.SQLITE_LIMIT_EXPR_DEPTH, 20),
            (s.SQLITE_LIMIT_COMPOUND_SELECT, 4),
            (s.SQLITE_LIMIT_ATTACHED, 0),
            (s.SQLITE_LIMIT_VARIABLE_NUMBER, 32),
        ):
            db.setlimit(lim, n)
        budget = 0

        def tick():
            nonlocal budget
            budget += 100
            return int(budget > 30000)

        db.set_progress_handler(tick, 100)
        db.set_authorizer(authorizer)
        try:
            out = db.execute(sql, args).fetchmany(51)
        except s.Error:
            raise No from None
        if changed or len(out) > 50 or len(json.dumps(out)) > 16384:
            raise No
        return out


def project(private=False, objection=False, withdraw=False):
    # Simulate the writer's classification decision before any query or rank.
    imported = [("team", x) for x in PUBLIC]
    links = [("team", e) for e in EDGES]
    if private:
        imported.extend(("private", x) for x in PRIVATE)
        links.append(("private", ("n0", "contradicts", "e3")))
    if objection:
        imported.append(("team", ("e5", "t4", "fact", 5, "contrary")))
        links.append(("team", ("e5", "contradicts", "e3")))
    records = [e for audience, e in imported if audience == "team"]
    edges = [e for audience, e in links if audience == "team"]
    unavailable = {"e3"} if withdraw else set()
    challenged = {t for _, r, t in edges if r == "contradicts"}
    for blocked in (unavailable, challenged):
        while True:
            new = {x for x, r, y in edges if r == "based_on" and y in blocked} - blocked
            if not new:
                break
            blocked.update(new)
    records = [x for x in records if x[0] not in unavailable]
    edges = [e for e in edges if not {e[0], e[2]}.intersection(unavailable)]
    with closing(s.connect(":memory:")) as db:
        db.execute("create virtual table terms using fts5(body,ref unindexed)")
        db.executemany("insert into terms values(?,?)", [(x[4], x[0]) for x in records])
        rank = db.execute(
            "select ref,rank from terms where terms match 'azure OR cobalt' order by rank,ref"
        ).fetchall()
    stats = restricted(
        records, edges, "select kind,count(ref) from events group by kind order by kind"
    )
    reports = {
        e[0]: ("contested" if e[0] in challenged else "reported")
        for e in records
        if e[2] == "report"
    }
    return dict(rank=rank, stats=stats, reports=reports)


def run():
    assert project() == project(private=True)
    assert set(project(objection=True)["reports"].values()) == {"contested"}
    assert project(withdraw=True)["reports"] == {}
    query = "select e.ref, l.target from events e join links l on e.ref=l.source where kind=? order by e.ref"
    assert restricted(PUBLIC, EDGES, query, ("report",)) == [("e3", "e1"), ("e4", "e3")]
    bad = [
        "update events set text=null",
        "select * from sqlite_schema",
        "pragma database_list",
        "select rowid from events",
        "select * from temp.unknown",
        'attach database ":memory:" as x',
        "select randomblob(1024)",
        "select ref from events;select ref from events",
        "select * from events a,events b,events c",
        "select * from terms",
        "with recursive q(x) as (values(1) union all select x+1 from q) select max(x) from q",
        "select count(a.ref) from events a,events b,events c,events d,events e,events f,events g,events h",
    ]
    tests = [(q, False) for q in bad] + [("select ref from events", True)]
    for q, changed in tests:
        try:
            restricted(PUBLIC, EDGES, q, changed=changed)
        except No:
            continue
        raise AssertionError("unexpected result")
    return dict(
        visible_after_private=project(private=True),
        visible_after_shared_challenge=project(objection=True),
        removed_copy=not project(withdraw=True)["reports"],
        denied_or_limited=len(bad),
        release_recheck=True,
    )


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
