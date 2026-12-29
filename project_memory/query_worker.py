"""Single-use interpreter for the public SQL relations. Only receives typed copies."""

import json
import re
import resource
import sqlite3
import sys
import time

TABLES = {
    "sessions": "session_ref actor_ref host run_ref started closed coverage",
    "turns": "session_ref turn_ref first_ordinal last_ordinal status",
    "events": "ref session_ref turn_ref step_ref action_ref call_ref ordinal observed_at kind provenance fidelity scope_ref run_ref text",
    "links": "source relation target",
    "claims": "ref subject predicate object status scope_ref expires",
    "coverage": "session_ref kind interval_ref state reason",
    "actions": "action_ref proposal_ref declaration_ref grounding_status result outcome_ref",
    "action_sources": "row_ref action_ref declaration_ref module_ref resource_ref revision_ref locator property relation result",
    "module_links": "row_ref module_ref resource_ref revision_ref relation basis_ref mapping_ref",
}
FUNCTIONS = {"count", "min", "max", "length", "coalesce"}
NUMBERS = {"started", "closed", "first_ordinal", "last_ordinal", "ordinal", "observed_at", "expires"}

# Only intentional exits carry a refusal. A crashed child is unavailable.
REJECTED = 64
STEP_LIMIT = 65
CPU_TIMEOUT = 75


def validate(ok):
    if not ok:
        raise ValueError()


def valid_bindings(values):
    return (
        isinstance(values, list)
        and len(values) <= 32
        and all(x is None or type(x) in (int, str) for x in values)
    )


def run():
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (1, 1))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (64 << 20, 64 << 20))
    data = json.loads(sys.stdin.buffer.read((4 << 20) + 1))
    sql, bindings, rows = data["sql"], data["bindings"], data["tables"]
    validate(0 < len(sql.encode()) <= 4096 and valid_bindings(bindings))
    # The grammar is intentionally a subset. The SQLite authorizer still
    # inspects every read and function when the statement is compiled.
    validate(re.fullmatch(r"[a-zA-Z0-9_ \t\r\n(),?.<>!=*]+", sql))
    atoms = re.findall("[a-z_][a-z_0-9]*", sql.lower())
    validate(atoms[0] == "select" and atoms.count("select") == 1 and atoms.count("join") <= 4)
    validate(
        "from" in atoms
        and not set(atoms).intersection(
            {
                "with",
                "over",
                "pragma",
                "explain",
                "recursive",
                "like",
                "glob",
                "match",
                "regexp",
                "collate",
                "natural",
                "intersect",
                "except",
                "union",
                "rowid",
                "_rowid_",
                "oid",
            }
        )
    )
    validate(set(rows) <= TABLES.keys())
    db = sqlite3.connect(":memory:", cached_statements=0)
    db.executescript(
        """
      PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON; PRAGMA hard_heap_limit=16777216;
    """
    )
    for table, names in TABLES.items():
        cols = names.split()
        spec = ",".join(c + (" INTEGER" if c in NUMBERS else " TEXT") for c in cols)
        db.execute(f"CREATE TABLE {table}({spec})")
        db.executemany(
            f"INSERT INTO {table} VALUES({','.join('?' for _ in cols)})",
            ([r.get(c) for c in cols] for r in rows.get(table, [])),
        )
    db.commit()
    db.execute("PRAGMA query_only=ON")
    for limit, value in [
        (sqlite3.SQLITE_LIMIT_SQL_LENGTH, 4096),
        (sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 20),
        (sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 32),
        (sqlite3.SQLITE_LIMIT_COLUMN, 32),
        (sqlite3.SQLITE_LIMIT_LENGTH, 1 << 18),
        (sqlite3.SQLITE_LIMIT_VDBE_OP, 5000),
        (sqlite3.SQLITE_LIMIT_ATTACHED, 0),
        (sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 1),
    ]:
        db.setlimit(limit, value)

    def audit(event, args):
        if event in {"open", "os.system", "os.fork", "os.exec", "subprocess.Popen"} or event.startswith(
            ("socket.", "sqlite3.load_extension", "ctypes.")
        ):
            raise PermissionError()

    sys.addaudithook(audit)
    reads = 0

    def authorize(op, table, col, database, via):
        nonlocal reads
        if op == sqlite3.SQLITE_SELECT:
            return sqlite3.SQLITE_OK
        if op == sqlite3.SQLITE_FUNCTION and col and col.lower() in FUNCTIONS:
            return sqlite3.SQLITE_OK
        if (
            op == sqlite3.SQLITE_READ
            and not via
            and database in (None, "main")
            and table in TABLES
            and (not col or col in TABLES[table].split())
        ):
            reads += 1
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    cycles = 0
    deadline = time.process_time() + 0.1
    stopped = None

    def stop():
        nonlocal cycles, stopped
        cycles += 1
        if time.process_time() >= deadline:
            stopped = CPU_TIMEOUT
        elif cycles > 4000:
            stopped = STEP_LIMIT
        return int(stopped is not None)

    db.set_authorizer(authorize)
    db.set_progress_handler(stop, 500)
    try:
        result = db.execute(sql, bindings)
        names = [d[0] for d in result.description]
        validate(reads and len(names) == len(set(names)))
        values = result.fetchmany(51)
    except sqlite3.OperationalError:
        if stopped is not None:
            sys.exit(stopped)
        raise
    validate(len(values) <= 50)
    out = json.dumps([dict(zip(names, row)) for row in values], ensure_ascii=False).encode()
    validate(len(out) <= 16384)
    sys.stdout.buffer.write(out)


if __name__ == "__main__":
    try:
        run()
    except (ValueError, IndexError, OverflowError, sqlite3.Error):
        sys.exit(REJECTED)
