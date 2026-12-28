"""One-shot disposable SQL worker. Input is only the approved logical window."""

import json
import errno
import os
import re
import resource
import signal
import socket
import sqlite3
import sys


def execute():
    signal.setitimer(signal.ITIMER_PROF, 0.1)
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (64 << 20, 64 << 20))
    data = json.load(sys.stdin)
    query, args, tables = data["query"], data["args"], data["tables"]
    if not re.fullmatch(r"[A-Za-z0-9_.,=<>?()*\s]+", query, re.ASCII):
        raise ValueError()
    words = re.findall(r"\b\w+\b", query.lower(), re.ASCII)
    functions = {"count", "min", "max", "length", "coalesce"}
    allowed = set(
        "select as inner left join on where from order by asc desc and or is null group limit distinct".split()
    )
    allowed |= functions | set(tables)
    for description in tables.values():
        allowed.update(description["columns"])
    aliases = set(re.findall(r"\bas\s+([a-z][a-z0-9_]*)", query.lower()))
    if not words or words[0] != "select" or words.count("select") != 1 or words.count("join") > 4:
        raise ValueError()
    if "limit" in words:
        if not re.search(r"\blimit\s+([1-9]|[1-4][0-9]|50)\s*$", query, re.I):
            raise ValueError()
        words = words[:-1]
    if set(words) - aliases - allowed or any(w in words for w in ("pragma", "union", "with", "attach")):
        raise ValueError()
    if len(args) > 32 or query.count("?") != len(args) or len(query.encode()) > 4096:
        raise ValueError()
    db = sqlite3.connect(":memory:", cached_statements=0, isolation_level=None)
    db.executescript(
        """
        PRAGMA trusted_schema=OFF;
        PRAGMA temp_store=MEMORY;
        PRAGMA cache_spill=OFF;
        PRAGMA hard_heap_limit=33554432;
    """
    )
    db.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
    db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 4096)
    db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 20)
    db.setlimit(sqlite3.SQLITE_LIMIT_VDBE_OP, 5000)
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 65536)
    db.setlimit(sqlite3.SQLITE_LIMIT_COLUMN, 32)
    # The parent constructs table/column names from a constant schema.
    for name, table in tables.items():
        columns = table["columns"]
        db.execute(f"CREATE TABLE {name} ({','.join(columns)})")
        db.executemany(f"INSERT INTO {name} VALUES ({','.join('?' for _ in columns)})", table["rows"])
    db.execute("PRAGMA query_only=ON")

    # No project or network descriptor is inherited. Once the immutable
    # window exists, also deny the kernel allocation of any new descriptor.
    resource.setrlimit(resource.RLIMIT_NOFILE, (0, 0))
    for probe in (lambda: os.open(os.devnull, os.O_RDONLY), socket.socket):
        try:
            probe()
        except OSError as exc:
            if exc.errno not in (errno.EMFILE, errno.EPERM, errno.EACCES):
                raise
        else:
            raise PermissionError()

    def protect(event, args):
        if event == "open" or event.split(".", 1)[0] in {"os", "subprocess", "socket", "ctypes", "sqlite3"}:
            raise PermissionError()

    sys.addaudithook(protect)

    def authorize(code, arg1, arg2, dbname, source):
        if code == sqlite3.SQLITE_SELECT:
            return sqlite3.SQLITE_OK
        if code == sqlite3.SQLITE_FUNCTION and arg2 in functions:
            return sqlite3.SQLITE_OK
        # count(*) can issue a columnless read with no database label.
        if (
            code == sqlite3.SQLITE_READ
            and arg1 in tables
            and (
                (arg2 == "" and dbname in ("main", None))
                or (dbname == "main" and arg2 in tables[arg1]["columns"])
            )
        ):
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    budget = 1000

    def stop():
        nonlocal budget
        budget -= 1
        return budget <= 0

    db.set_authorizer(authorize)
    db.set_progress_handler(stop, 1000)
    cur = db.execute(query, args)
    columns = [item[0] for item in cur.description]
    if len(columns) != len(set(columns)):
        raise ValueError()
    rows = [dict(zip(columns, row)) for row in cur.fetchmany(51)]
    result = json.dumps(rows, allow_nan=False)
    if len(rows) > 50 or len(result.encode()) > 16384:
        raise ValueError()
    return result


try:
    print(execute())
except Exception:
    sys.exit(1)
