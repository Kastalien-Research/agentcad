"""Durable state for one independently running subscription."""

import fcntl
import json
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def locked_state(path: Path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_suffix(path.suffix + ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError(f"Another recipient owns {path}") from error
        state = json.loads(path.read_text()) if path.exists() else {}

        def save():
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
                temporary = Path(out.name)
                try:
                    json.dump(state, out, separators=(",", ":"))
                    out.flush()
                    os.fsync(out.fileno())
                except BaseException:
                    temporary.unlink(missing_ok=True)
                    raise
            try:
                os.replace(temporary, path)
                directory = os.open(path.parent, os.O_RDONLY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                temporary.unlink(missing_ok=True)

        yield state, save
