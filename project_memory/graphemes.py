"""Unicode text windows over verified event bytes. No normalization or disk cache."""

import json
import shutil
import struct
import subprocess
from pathlib import Path

from .validation import MAX_BODY, Fault, require

WORKER = Path(__file__).resolve().with_suffix(".mjs")
NODE = shutil.which("node")


def simple_boundary(body, i):
    # Adjacent ASCII scalars always separate clusters except between CR and LF.
    return i == 0 or i == len(body) or (body[i - 1] < 128 and body[i] < 128 and body[i - 1 : i + 1] != b"\r\n")


def aligned(requests):
    """Resolve nontrivial edges in a bounded batch using the local Node runtime."""
    windows = []
    pending = []
    wire = bytearray()
    for body, lo, hi in requests:
        if simple_boundary(body, lo) and simple_boundary(body, hi):
            windows.append((lo, hi))
        else:
            pending.append(len(windows))
            windows.append(None)
            wire.extend(struct.pack(">III", len(body), lo, hi))
            wire.extend(body)
    if not pending:
        return windows
    require(NODE, "UNAVAILABLE")
    try:
        reply = subprocess.run(
            [NODE, str(WORKER)],
            input=wire,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            cwd=WORKER.parent,
            env={},
            timeout=2,
            check=True,
        )
        answers = json.loads(reply.stdout)
        require(type(answers) is list and len(answers) == len(pending), "INCOMPLETE")
        for i, pair in zip(pending, answers):
            if pair is None:
                continue
            _, lo, hi = requests[i]
            require(
                isinstance(pair, list)
                and len(pair) == 2
                and all(type(n) is int for n in pair)
                and lo <= pair[0] <= pair[1] <= hi,
                "INCOMPLETE",
            )
            windows[i] = tuple(pair)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Fault("UNAVAILABLE") from None
    return windows


def exact_text(body, lo, hi):
    # Check both ends even when lo == hi. Decoding an empty slice alone says
    # nothing about its position in the original event.
    require(all(i == len(body) or body[i] & 0xC0 != 0x80 for i in (lo, hi)), "BYTE_BOUNDARY")
    try:
        body.decode("utf-8")  # A binary representation might contain invalid bytes outside the span.
        require(aligned([(body, lo, hi)])[0] == (lo, hi), "BYTE_BOUNDARY")
        return body[lo:hi].decode("utf-8")
    except UnicodeError:
        raise Fault("BYTE_BOUNDARY") from None


def previews(entries, limit):
    """Trim only display previews. Keep each request below one max-size body plus headers."""

    def render(batch):
        positions = aligned([(raw, start, min(start + limit, len(raw))) for _, raw, start in batch])
        for (key, raw, _), span in zip(batch, positions):
            lo, hi = span or (0, 0)
            yield key, lo, hi, raw[lo:hi].decode("utf-8")

    batch, size = [], 0
    for key, raw, start in entries:
        if size + len(raw) > MAX_BODY:
            yield from render(batch)
            batch, size = [], 0
        batch.append((key, raw, start))
        size += len(raw)
    yield from render(batch)
