"""Single-use in-memory query engine. Receives only approved primitive rows."""
import json
import os
import re
import resource
import signal
import sqlite3
import sys

def guard(ok):
    if not ok:
        raise ValueError()

def restrict():
    # Libraries have already loaded. There are no database files or extension
    # handles. This worker has no inherited project cwd, env or extra fds.
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (1, 1))
    if sys.platform == 'linux':
        resource.setrlimit(resource.RLIMIT_AS, (64 << 20, 64 << 20))
    signal.setitimer(signal.ITIMER_PROF, 0.10)
    def audit(name, args):
        if name == 'open' or name.startswith(('socket.', 'subprocess.', 'os.', 'ctypes.', 'sqlite3.load')):
            raise PermissionError()
    sys.addaudithook(audit)

def query(data):
    db = sqlite3.connect(':memory:', cached_statements=0, isolation_level=None)
    db.executescript('PRAGMA temp_store=MEMORY;PRAGMA trusted_schema=OFF;PRAGMA hard_heap_limit=12582912;')
    for name, fields in data['schema'].items():
        guard(re.fullmatch('[a-z_]+', name) and all(re.fullmatch('[a-z_]+', f) for f in fields))
        db.execute('CREATE TABLE ' + name + '(' + ', '.join('"' + f + '"' for f in fields) + ')')
        db.executemany('INSERT INTO ' + name + ' VALUES (' + ','.join('?' for _ in fields) + ')',
                       ([row.get(f) for f in fields] for row in data['rows'][name]))
    db.execute('PRAGMA query_only=ON')
    for flag, size in [('LENGTH', 65536), ('SQL_LENGTH', 4096), ('COLUMN', 32), ('EXPR_DEPTH', 20),
                       ('COMPOUND_SELECT', 1), ('VDBE_OP', 3500), ('ATTACHED', 0), ('VARIABLE_NUMBER', 32),
                       ('WORKER_THREADS', 0), ('FUNCTION_ARG', 8)]:
        db.setlimit(getattr(sqlite3, 'SQLITE_LIMIT_' + flag), size)
    functions = {'count', 'min', 'max', 'length', 'coalesce'}
    def allow(code, a, b, dbname, trigger):
        if code == sqlite3.SQLITE_SELECT:
            return sqlite3.SQLITE_OK
        if code == sqlite3.SQLITE_READ and a in data['schema'] and b in data['schema'][a] + [''] and dbname in (None, 'main'):
            return sqlite3.SQLITE_OK
        if code == sqlite3.SQLITE_FUNCTION and b in functions:
            return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    db.set_authorizer(allow)
    ticks = iter(range(200))
    db.set_progress_handler(lambda: 1 if next(ticks, None) is None else 0, 1000)
    # Neither strings, quoted identifiers, comments nor escaped syntax enter
    # the grammar. Prepare a fresh statement from allowlisted tokens.
    tokens = re.findall(r'[A-Za-z_][A-Za-z_0-9]*|\d+|<=|>=|<>|!=|[().,?*=<>]|\S', data['sql'].lower(), re.ASCII)
    guard(tokens and tokens[0] == 'select' and tokens.count('select') == 1 and
          tokens.count('from') == 1 and tokens.count('join') <= 4)
    keywords = set('select distinct as from where join inner on left and or not is null group by order asc desc limit'.split())
    allowed = keywords | functions | set(data['schema']) | set(sum(data['schema'].values(), []))
    joins = 0
    for i, t in enumerate(tokens):
        if t == 'from':
            joins = 1
        elif t in ('where','order','group','limit'):
            joins = 0
        elif t == ',' and joins:
            raise ValueError()
        guard(t in allowed or re.fullmatch(r'[a-z]|\d{1,4}|<=|>=|<>|!=|[().,?*=<>]', t))
        if t in functions:
            guard(i + 1 < len(tokens) and tokens[i + 1] == '(')
    cursor = db.execute(' '.join(tokens), data['bindings'])
    names = [col[0] for col in cursor.description]
    guard(len(names) == len(set(names)))
    result = [dict(zip(names, row)) for row in cursor.fetchmany(51)]
    output = json.dumps(result, allow_nan=False, separators=(',', ':'))
    guard(len(result) <= 50 and len(output) <= 16384)
    return output

if __name__ == '__main__':
    try:
        restrict()
        data = json.loads(sys.stdin.buffer.read((4 << 20) + 1))
        print(query(data))
    except sqlite3.Error as exc:
        # Instruction exhaustion interrupts the statement. Keep all engine
        # text and partially collected rows inside the worker.
        if getattr(exc, 'sqlite_errorcode', None) in (
                sqlite3.SQLITE_INTERRUPT, sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            sys.exit(75)
        sys.exit(64)
    except (ValueError, OverflowError):
        sys.exit(64)
    except MemoryError:
        sys.exit(75)
    except Exception:
        sys.exit(1)
