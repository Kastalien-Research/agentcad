"""One operation per child, keeping all trusted and historical state out of Code Mode."""

from pathlib import Path
import os
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from authority import Broker, initialize
from common import MAX_WIRE, Fault, decode, encode, fields, require
import review
import actions
import reader
import publication
import contracts
import beliefs
import recovery
import hub
import topics
import investigation


def main():
    os.umask(0o077)
    value = sys.stdin.buffer.read(MAX_WIRE + 1)
    require(len(value) <= MAX_WIRE, "LIMIT")
    data = fields(decode(value), "project request", "credential")
    project = data["project"]
    if sys.argv[1:] == ["init"]:
        return initialize(project, data["request"])
    credential = Path(data["credential"])
    stat = credential.stat()
    require(
        not credential.is_symlink() and not stat.st_mode & 0o077 and stat.st_uid == os.getuid(),
        "UNAUTHENTICATED",
    )
    b = Broker(project, credential.read_text())
    try:
        return b.call(data["request"])
    finally:
        b.close()


if __name__ == "__main__":
    try:
        answer = main()
        print(encode(answer))
    except Exception as error:
        code = "UNAVAILABLE"
        if isinstance(error, Fault):
            code = str(error)
        elif isinstance(error, (ValueError, TypeError, KeyError, RecursionError)):
            code = "INVALID"
        elif isinstance(error, sqlite3.IntegrityError):
            code = "CONFLICT"
        elif getattr(error, "sqlite_errorcode", -1) == sqlite3.SQLITE_BUSY:
            code = "BUSY"
        print(encode({"error": code}))
        sys.exit(1)
