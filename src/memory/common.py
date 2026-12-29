"""Small wire and SQLite primitives shared by the local authorities."""

import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time

BASE = Path(__file__).resolve().parent
SCHEMA = "uc.memory/1"
OPERATIONS = {}
MAX_WIRE = 12 * 1024 * 1024
DAY = 86400000


class Fault(Exception):
    pass


def require(value, code="INVALID"):
    if not value:
        raise Fault(code)
    return value


def uid():
    return secrets.token_hex(16)


def now():
    return time.time_ns() // 1000000


def encode(value):
    return json.dumps(value, allow_nan=False, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


def decode(raw):
    def pairs(items):
        obj = dict(items)
        require(len(obj) == len(items))
        return obj

    def integer_field(value):
        return integer(int(value), -(2**53 - 1))

    def fraction(value):
        number = float(value)
        require(math.isfinite(number) and abs(number) < 2**53)
        return number

    obj = json.loads(
        raw,
        object_pairs_hook=pairs,
        parse_int=integer_field,
        parse_float=fraction,
        parse_constant=lambda _: require(False),
    )
    require(encode(obj).encode("utf8"))
    return obj


def digest(value):
    return hashlib.sha256(value if isinstance(value, bytes) else encode(value).encode()).hexdigest()


def mac(key, value):
    return hmac.new(key, encode(value).encode(), "sha256").hexdigest()


def ident(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_:.@-]{0,159}", value))
    return value


def integer(value, low=0, high=2**53 - 1):
    require(type(value) is int and low <= value <= high)
    return value


def label(value, maximum=1024):
    require(isinstance(value, str) and value.strip() and len(value.encode()) <= maximum)
    return value


def array(value, validate=ident, maximum=64):
    require(isinstance(value, list) and len(value) <= maximum)
    return [validate(item) for item in value]


def fields(obj, required="", optional=""):
    require(isinstance(obj, dict))
    req = set(required.split())
    require(req <= obj.keys() <= (req | set(optional.split())))
    return obj


def operation(name, role, required="", optional="", *, feature=None, mutation=True, archive=False):
    def register(fn):
        assert name not in OPERATIONS
        OPERATIONS[name] = (role, feature, mutation, archive, required, optional, fn)
        return fn

    return register


def connect(path, create=False):
    require(create or path.is_file(), "UNAVAILABLE")
    require(not path.is_symlink(), "UNAVAILABLE")
    db = sqlite3.connect(
        path.as_uri() + ("?mode=rwc" if create else "?mode=rw"), timeout=1, isolation_level=None, uri=True
    )
    db.row_factory = sqlite3.Row
    db.executescript(
        """
      PRAGMA foreign_keys=ON;
      PRAGMA trusted_schema=OFF;
      PRAGMA temp_store=MEMORY;
      PRAGMA secure_delete=ON;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=1000;
    """
    )
    require(
        all(
            db.execute("PRAGMA " + k).fetchone()[0] == v
            for k, v in [
                ("foreign_keys", 1),
                ("trusted_schema", 0),
                ("secure_delete", 1),
                ("synchronous", 2),
            ]
        ),
        "UNSUPPORTED",
    )
    return db


def save_key(path, token):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(token)
        file.flush()
        os.fsync(file.fileno())
