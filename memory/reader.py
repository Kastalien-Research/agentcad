"""Disposable evaluator for a bounded, already-authorized SQL window.

No database filenames, credentials or source connection. The grammar has no
strings or comments. Bind user values using ?. SQLite's authorizer is the final
authority over every prepared opcode that can access an object or function.
"""
import json
import re
import resource
import signal
import sqlite3
import sys

MAX = 64 << 20
ALLOWED = {"min", "max", "count", "length", "coalesce"}
TOKEN = re.compile(r"[a-z_][a-z0-9_]*|[0-9]+|\?|<>|!=|<=|>=|[(),.<>*=]|\s+", re.I)


class Rejected(Exception):
    """Only statement validation and authorization can produce a denial."""


def validate(statement, values):
    tokens = TOKEN.findall(statement)
    if not tokens or "".join(tokens) != statement:
        raise Rejected
    words = [token.lower() for token in tokens if not token.isspace()]
    if words[0] != "select" or words.count("select") != 1 or words.count("join") > 4:
        raise Rejected
    if len(words) > 512 or words.count("?") != len(values):
        raise Rejected
    if any(word in words for word in ("with", "over", "recursive", "cross", "pragma", "union", "attach", "window", "glob", "regexp")):
        raise Rejected
    # Only numeric LIMIT and OFFSET literals are accepted. Values are bound.
    for index, word in enumerate(words):
        if word.isdecimal() and (not index or words[index - 1] not in ("limit", "offset")):
            raise Rejected
    # Disallow implicit joins via comma in the FROM clause.
    collecting = False
    for word in words:
        if word == "from":
            collecting = True
        if word in ("where", "group", "order", "limit"):
            collecting = False
        if collecting and word == ",":
            raise Rejected


def execute():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    if sys.platform == "linux":
        resource.setrlimit(resource.RLIMIT_DATA, (MAX, MAX))
        resource.setrlimit(resource.RLIMIT_AS, (MAX, MAX))
    signal.setitimer(signal.ITIMER_PROF, .100)
    payload = json.loads(sys.stdin.buffer.read((4 << 20) + 1))
    sql, params = payload["sql"], payload["bindings"]
    validate(sql, params)
    db = sqlite3.connect(":memory:", cached_statements=0)
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA automatic_index=OFF")
    db.execute("PRAGMA cache_size=-512")
    if db.execute("PRAGMA hard_heap_limit=16777216").fetchone()[0] > 16777216:
        raise ValueError
    columns = payload["columns"]
    for table, names in columns.items():
        # This metadata comes solely from the static broker schema.
        if not all(re.fullmatch(r"[a-z_]+", key) for key in [table, *names]):
            raise ValueError
        db.execute(f"CREATE TABLE {table}({','.join(names)})")
        marks = ",".join("?" for _ in names)
        db.executemany(f"INSERT INTO {table} VALUES({marks})", payload["rows"][table])
    db.commit()
    db.execute("PRAGMA query_only=ON")
    # After startup deny any extra descriptor, including network or file access.
    resource.setrlimit(resource.RLIMIT_NOFILE, (0, 0))
    if hasattr(db, "setlimit"):
        for setting, cap in [(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 4096),
                             (sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 32),
                             (sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 1),
                             (sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 20),
                             (sqlite3.SQLITE_LIMIT_COLUMN, 40),
                             (sqlite3.SQLITE_LIMIT_LENGTH, 32768),
                             (sqlite3.SQLITE_LIMIT_VDBE_OP, 5000)]:
            db.setlimit(setting, cap)
    else:
        raise ValueError

    def authorize(op, table, column, database, source):
        if op == sqlite3.SQLITE_SELECT:
            return sqlite3.SQLITE_OK
        # SQLite supplies no database for count(*) with an empty column.
        if op == sqlite3.SQLITE_READ and (database == "main" or not database and not column) and table in columns:
            if not column or column in columns[table]:
                return sqlite3.SQLITE_OK
        if op == sqlite3.SQLITE_FUNCTION and column in ALLOWED:
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    budget = 500

    def progress():
        nonlocal budget
        budget -= 1
        return int(budget <= 0)

    db.set_authorizer(authorize)
    db.set_progress_handler(progress, 1000)
    try:
        cursor = db.execute(sql, params)
        names = [column[0] for column in cursor.description]
        if len(set(names)) != len(names):
            raise Rejected
        result = [dict(zip(names, row)) for row in cursor.fetchmany(51)]
    except sqlite3.Error as exc:
        if budget <= 0:
            sys.exit(65)  # Instruction budget exhausted. Never return a partial aggregate.
        if getattr(exc, "sqlite_errorcode", None) in (
            sqlite3.SQLITE_AUTH, sqlite3.SQLITE_ERROR, sqlite3.SQLITE_MISMATCH,
            sqlite3.SQLITE_RANGE, sqlite3.SQLITE_TOOBIG,
        ) or isinstance(exc, sqlite3.ProgrammingError):
            raise Rejected from None
        raise
    data = json.dumps(result, separators=(",", ":"))
    if len(result) > 50 or len(data) > 16384:
        sys.exit(66)  # Row or byte budget exhausted.
    print('{"stopReason":"complete","items":' + data + "}")


if __name__ == "__main__":
    try:
        execute()
    except Rejected:
        sys.exit(64)
    except Exception:
        sys.exit(1)
