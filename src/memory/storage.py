"""One audience per file and FTS corpus. SQLite rollback journals commit
authority state, admission, indexes and local standing copies together."""

import base64
import codecs
import os
from pathlib import Path
import re
import sqlite3

from common import (
    BASE,
    DAY,
    Fault,
    array,
    connect,
    decode,
    digest,
    encode,
    fields,
    ident,
    integer,
    label,
    mac,
    operation,
    require,
    uid,
)

PAGE = 65536
MAX_BODY = PAGE * 128
HOST_KINDS = {
    "start",
    "resume",
    "request",
    "proposal",
    "denied",
    "approved",
    "dispatch",
    "timeout",
    "tool_error",
    "result",
    "returned",
    "test_result",
    "open",
    "effect",
    "measurement",
    "reset",
    "end",
    "gap",
    "unknown",
    "aborted",
    "child",
    "submission",
    "stop",
}
REPORT_KINDS = {"observation", "claim", "challenge", "declaration", "curated", "correction"}
KINDS = HOST_KINDS | REPORT_KINDS | {"posted", "impact", "assignment", "change_report"}
OUTCOMES = {"test_result", "tool_error", "result", "denied", "timeout", "unknown", "effect"}
LINKS = {
    "observed_from",
    "based_on",
    "responds_to",
    "contradicts",
    "supersedes",
    "derived_from",
    "corrects",
    "related",
    "caused",
    "extracted_from",
}
SENSITIVE = re.compile(
    r"(?i)(?:authorization\s*:|bearer\s+[a-z0-9._~-]+|-----begin .*private key|"
    r"\b(?:secret|password|token|credential|api[_-]?key|cookie|private[_-]?key)\b[\"'\s]*[:=]|"
    r"\b(?:sk-|ghp_|AKIA)[a-z0-9_-]{10,}|(?:https?|postgres(?:ql)?|mysql)://\S*[@?]|"
    r"decision-wiki|decision context for module|reversal conditions|(?:^|\s)/(?:users|home|etc)/|"
    r"\.claude/|\.env\b|(?:^|\s)D-\d{4}\.md)"
)


def inspect_text(value):
    require(isinstance(value, str) and len(value.encode()) <= MAX_BODY, "LIMIT")
    # Accept only explicitly permitted, flat visible text. Never unpack opaque
    # request payloads or structured tool responses into a guessed safe body.
    require(not SENSITIVE.search(value) and not re.search(r"\\u[0-9a-fA-F]{4}|%[a-fA-F0-9]{2}", value))
    require(not value.lstrip().startswith(("{", "[")))
    for match in re.finditer(r"[a-zA-Z0-9+/]{16,}={0,2}", value):
        token = match.group()
        # Opaque encodings are outside the approved plain-text class.
        require(len(set(token)) < 5 or (token.isalpha() and len(token) < 48))
    return value


@operation("createVault", "admin", "name retentionMs quota classes", "owner standing")
def create(b, p):
    name = ident(p["name"])
    owner = ident(p["owner"]) if "owner" in p else None
    classes = fields(p["classes"], "kinds", "text binary")
    require(set(array(classes["kinds"])) <= KINDS)
    for key in ("text", "binary"):
        require(set(array(classes.get(key, []))) <= set(classes["kinds"]))
    target = p.get("standing")
    if target is not None:
        require(owner, "INVALID")
        fields(target, "destination kinds")
        dest = b.one(
            "SELECT * FROM vaults WHERE name=? AND owner IS NULL AND active=1", ident(target["destination"])
        )
        require(
            set(array(target["kinds"])) <= set(classes["kinds"]) & set(decode(dest["classes"])["kinds"])
        )
    retention = integer(p["retentionMs"], 1000, 3650 * DAY)
    limit = integer(p["quota"], PAGE)
    vid, inc = uid(), uid()
    b.sql(
        """INSERT INTO vaults(name,id,owner,incarnation,generation,retention,quota,classes,standing)
             VALUES(?,?,?,?,1,?,?,?,?)""",
        name,
        vid,
        owner,
        inc,
        retention,
        limit,
        encode(classes),
        encode(target) if target else None,
    )
    db = connect(b.root / (vid + ".sqlite"), create=True)
    try:
        db.executescript((BASE / "archive.sql").read_text())
        db.execute("INSERT INTO identity VALUES(?,?,0,0)", (vid, inc))
    finally:
        db.close()
    return {"vault": name, "id": vid}


def attach_file(b, vault, alias):
    require(alias in ("archive", "peer"))
    path = b.root / (vault["id"] + ".sqlite")
    require(path.is_file() and not path.is_symlink(), "UNAVAILABLE")
    b.sql(f"ATTACH DATABASE ? AS {alias}", path.as_uri() + "?mode=rw")
    b.sql(f"PRAGMA {alias}.secure_delete=ON")
    require(b.sql(f"PRAGMA {alias}.secure_delete").fetchone()[0] == 1, "UNSUPPORTED")
    require(b.sql(f"PRAGMA {alias}.journal_mode").fetchone()[0] == "delete", "UNSUPPORTED")
    require(b.sql(f"PRAGMA {alias}.user_version").fetchone()[0] == 1, "UNSUPPORTED")


def attach(b):
    v = b.one("SELECT * FROM vaults WHERE name=? AND active", b.grant["audience"])
    attach_file(b, v, "archive")
    b.attached = True
    b.alias = "archive"
    b.valid_until = 2**53 - 1


def check_identity(b, v):
    row = b.one(f"SELECT * FROM {b.alias}.identity")
    require(
        row["id"] == v["id"]
        and row["incarnation"] == v["incarnation"]
        and row["checkpoint"] == v["checkpoint"],
        "REAUTHORIZE",
    )


def authorize(b):
    v = b.one("SELECT * FROM vaults WHERE name=? AND active", b.grant["audience"])
    require(v["owner"] in (None, b.actor), "UNAVAILABLE")
    cleanup = b.op in {"withdraw", "denySource", "denyPosition", "purge", "restore", "rebuild"}
    if b.op in {
        "openStream",
        "sealStream",
        "capture",
        "propose",
        "ground",
        "curate",
        "challenge",
        "report",
        "leaseFeed",
        "importPage",
        "publishEvidence",
    }:
        require(
            b.row(
                "SELECT 1 FROM writer_fences WHERE grant_id=? AND incarnation=?",
                b.grant["id"],
                v["incarnation"],
            ),
            "FENCED",
        )
    if not v["owner"] and not cleanup:
        require("team" in b.features, "UNSUPPORTED")
    b.vault = v
    if b.op != "restore":
        check_identity(b, v)
    b.classes = decode(v["classes"])
    if not cleanup:
        # Search statistics may never include expired rows. Purge on first
        # access even if a maintenance process wasn't running.
        expired = b.rows("SELECT eid FROM archive.events WHERE expires<=?", b.now)
        if expired:
            retire_copies(b, expire(b, [item["eid"] for item in expired]))
        boundary = b.one("SELECT min(expires) AS deadline FROM archive.events")["deadline"]
        if boundary is not None:
            b.valid_until = boundary


def advance(b, invalidating=False):
    b.sql(
        f"UPDATE {b.alias}.identity SET checkpoint=checkpoint+1,invalidation=invalidation+?",
        int(invalidating),
    )
    b.sql(
        "UPDATE vaults SET checkpoint=checkpoint+1,generation=generation+? WHERE id=?",
        int(invalidating),
        b.vault["id"],
    )
    b.vault["checkpoint"] += 1
    if invalidating:
        b.vault["generation"] += 1


def prefix(b):
    return "ucmem://{}/{}/{}/{}/e/".format(
        b.identity["authority"], b.project["id"], b.vault["id"], b.vault["incarnation"]
    )


def ref(b, eid):
    return prefix(b) + eid + "/r1"


def eid_of(b, address):
    require(isinstance(address, str) and address.startswith(prefix(b)), "UNAVAILABLE")
    rest = address[len(prefix(b)) :]
    require(re.fullmatch("[a-f0-9]{32}/r1", rest), "UNAVAILABLE")
    return rest[:32]


def lookup(b, address):
    return b.one(f"SELECT * FROM {b.alias}.events WHERE eid=? AND expires>?", eid_of(b, address), b.now)


def body(b, row):
    require(row["hash"] is not None, "UNAVAILABLE")
    parts = b.rows(f"SELECT * FROM {b.alias}.parts WHERE eid=? ORDER BY part", row["eid"])
    size = row["size"]
    require(len(parts) == (size + PAGE - 1) // PAGE, "UNAVAILABLE")
    for i, part in enumerate(parts):
        require(part["part"] == i and len(part["data"]) == min(PAGE, size - i * PAGE), "UNAVAILABLE")
    data = b"".join(part["data"] for part in parts)
    require(len(data) == size and digest(data) == row["hash"], "UNAVAILABLE")
    return data


def access(b, kind, payload):
    require(kind in b.classes["kinds"], "UNSUPPORTED")
    if payload is None or "bodies" not in b.features:
        return None, "metadata"
    fields(payload, "encoding value", "fidelity")
    encoding = payload["encoding"]
    require(encoding in ("text", "base64"))
    fidelity = payload.get("fidelity", "exact")
    require(fidelity in ("exact", "redacted", "partial"))
    if encoding == "text" and kind in b.classes.get("text", []):
        return inspect_text(payload["value"]).encode(), fidelity
    if encoding == "base64" and kind in b.classes.get("binary", []):
        raw = base64.b64decode(payload["value"], validate=True)
        require(len(raw) <= MAX_BODY, "LIMIT")
        inspect_text(raw.decode("utf8", "replace"))
        return raw, "binary" if fidelity == "exact" else "partial_binary"
    return None, "metadata"


def stream(b):
    namespace = mac(b.key, [b.vault["id"], b.session["sid"]])
    row = b.row(f"SELECT * FROM {b.alias}.streams WHERE namespace=?", namespace)
    if row:
        return row
    sid = uid()
    b.sql(
        f"""INSERT INTO {b.alias}.streams(sid,namespace,actor,host,scope,parent,opened)
             VALUES(?,?,?,?,?,?,?)""",
        sid,
        namespace,
        b.actor,
        b.session["host"],
        encode(b.scope),
        "child" if b.session["child"] else None,
        b.now,
    )
    advance(b)
    return b.one(f"SELECT * FROM {b.alias}.streams WHERE sid=?", sid)


def native_key(b, key):
    return mac(
        b.key,
        [
            b.vault["id"],
            b.actor,
            b.session["host"],
            b.session["session"],
            b.session["child"],
            b.session["worktree"],
            key,
        ],
    )


def action_key(b, key):
    return mac(b.key, [b.vault["id"], b.session["sid"], "action", ident(key)])[:32]


def store_parts(b, event, data):
    if data is not None:
        for offset in range(0, len(data), PAGE):
            b.sql(
                f"INSERT INTO {b.alias}.parts VALUES(?,?,?)",
                event["eid"],
                offset // PAGE,
                data[offset : offset + PAGE],
            )
        if "binary" not in event["fidelity"]:
            b.sql(f"INSERT INTO {b.alias}.search(rowid,body) VALUES(?,?)", event["seq"], data.decode())
        body(b, event)


def append(
    b, kind, role, p, meta, *, payload=None, links=(), native=None, duration=None, action_override=None
):
    sid = stream(b)
    source = native_key(b, native or [role, b.request])
    nonce = mac(b.key, [b.grant["id"], b.request, native])
    denied = b.row(
        """SELECT 1 FROM suppressed WHERE vault=? AND category='source'
                    AND identity=?""",
        b.vault["id"],
        source,
    )
    require(not denied, "UNAVAILABLE")
    data, fidelity = access(b, kind, payload)
    pos = integer(p.get("position", sid["next"]), 1)
    fingerprint = mac(b.key, [kind, role, meta, p, links])
    prior = b.row(
        f"""SELECT * FROM {b.alias}.positions WHERE native=? OR (sid=? AND nonce=?)""",
        source,
        sid["sid"],
        nonce,
    )
    if prior:
        require(prior["fingerprint"] == fingerprint and prior["native"] == source, "KEY_REUSED")
        require(prior["eid"], "UNAVAILABLE")
        return {"ref": ref(b, prior["eid"]), "position": prior["pos"]}
    require(not sid["closed"] and p.get("generation", sid["generation"]) == sid["generation"], "FENCED")
    require(pos == sid["next"], "RESYNC")
    last = integer(p.get("through", pos), pos, pos + 9999)
    require(last == pos or kind == "gap")
    if b.row(
        "SELECT 1 FROM suppressed WHERE vault=? AND category='position' AND identity=?",
        b.vault["id"],
        mac(b.key, [sid["namespace"], pos]),
    ):
        b.sql("INSERT OR IGNORE INTO suppressed VALUES(?,?,?)", b.vault["id"], "source", source)
        b.sql(
            f"INSERT INTO {b.alias}.positions VALUES(?,?,?,?,?,NULL,NULL)",
            sid["sid"],
            pos,
            last,
            nonce,
            source,
        )
        b.sql(f"UPDATE {b.alias}.streams SET next=? WHERE sid=?", last + 1, sid["sid"])
        advance(b, invalidating=True)
        return {"kind": "withheld", "position": pos}
    used = b.one(f"SELECT COALESCE(sum(size),0)+count(*)*384 AS bytes FROM {b.alias}.events")["bytes"]
    if used + (len(data) if data is not None else 0) + 384 > b.vault["quota"]:
        require(used < b.vault["quota"] + PAGE, "LIMIT")
        data, fidelity, meta, links, kind = None, "metadata", {"reason": "quota"}, (), "gap"
    if fidelity == "partial_binary" and payload["fidelity"] == "redacted":
        # Keep the redaction marker only when this audience admitted the bytes.
        meta = {**meta, "redacted": True}
    eid = uid()
    expires = b.now + min(duration or b.vault["retention"], b.vault["retention"])
    if links:
        for relation, target in links:
            require(relation in LINKS)
            expiry = b.one(f"SELECT expires FROM {b.alias}.events WHERE eid=? AND expires>?", target, b.now)
            if relation in {"based_on", "derived_from", "extracted_from"}:
                expires = min(expires, expiry["expires"])

    def local_key(key):
        if key in p:
            return mac(b.key, [sid["sid"], key, ident(p[key])])[:32]

    action = action_override or (action_key(b, p["action"]) if "action" in p else None)
    # An explicit zero-length body has a digest. A metadata record never does.
    cur = b.sql(
        f"""INSERT INTO {b.alias}.events(eid,sid,kind,role,observed,admitted,expires,context,
                 turn,step,call,action,fidelity,size,hash,meta) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        eid,
        sid["sid"],
        kind,
        role,
        integer(p.get("observed", b.now)),
        b.now,
        expires,
        b.session["context"],
        local_key("turn"),
        local_key("step"),
        local_key("call"),
        action,
        fidelity,
        len(data) if data is not None else None,
        digest(data) if data is not None else None,
        encode(meta),
    )
    row = b.one(f"SELECT * FROM {b.alias}.events WHERE seq=?", cur.lastrowid)
    store_parts(b, row, data)
    b.sql("INSERT INTO admissions VALUES(?,?,?)", b.vault["id"], eid, expires)
    for relation, target in set(links):
        b.sql(f"INSERT INTO {b.alias}.links VALUES(?,?,?)", eid, relation, target)
    b.sql(
        f"INSERT INTO {b.alias}.positions VALUES(?,?,?,?,?,?,?)",
        sid["sid"],
        pos,
        last,
        nonce,
        source,
        eid,
        fingerprint,
    )
    b.sql(
        f"UPDATE {b.alias}.streams SET next=?,closed=? WHERE sid=?",
        last + 1,
        b.now if kind == "end" else None,
        sid["sid"],
    )
    if kind == "reset" and b.alias == "archive":
        b.sql("UPDATE sessions SET context=context+1 WHERE sid=?", b.session["sid"])
    advance(b)
    b.valid_until = min(b.valid_until, expires)
    return {
        "ref": ref(b, eid),
        "position": pos,
        "fidelity": fidelity,
        "kind": kind,
        "pressure": used * 5 >= b.vault["quota"] * 4,
        "actionRef": action,
    }


def veto(b, eid, reason):
    # A fixed view may not keep using a corrected declaration or refuted lead.
    b.sql("UPDATE vaults SET generation=generation+1 WHERE id=?", b.vault["id"])
    b.vault["generation"] += 1
    b.sql(f"INSERT OR IGNORE INTO {b.alias}.veto VALUES(?,?)", eid, reason)
    b.sql("INSERT OR IGNORE INTO vetoes VALUES(?,?,?)", b.vault["id"], eid, reason)
    if reason == "refuted":
        b.sql(f"UPDATE {b.alias}.veto SET reason=? WHERE eid=?", reason, eid)
        b.sql("UPDATE vetoes SET reason=? WHERE vault=? AND eid=?", reason, b.vault["id"], eid)


def expire(b, roots):
    pending = list(roots)
    removed = set()
    while pending:
        eid = pending.pop()
        if eid in removed:
            continue
        removed.add(eid)
        # Delete derived content before retiring the path that proves its dependence.
        pending.extend(
            row["source"]
            for row in b.rows(
                f"SELECT source FROM {b.alias}.links WHERE target=? AND relation NOT IN ('contradicts','supersedes')",
                eid,
            )
        )
    for eid in removed:
        event = b.row(f"SELECT * FROM {b.alias}.events WHERE eid=?", eid)
        if not event:
            continue
        for pos in b.rows(f"SELECT native FROM {b.alias}.positions WHERE eid=?", eid):
            b.sql("INSERT OR IGNORE INTO suppressed VALUES(?,?,?)", b.vault["id"], "source", pos["native"])
        b.sql("INSERT OR IGNORE INTO suppressed VALUES(?,?,?)", b.vault["id"], "event", eid)
        b.sql("DELETE FROM admissions WHERE vault=? AND eid=?", b.vault["id"], eid)
        b.sql(f"UPDATE {b.alias}.positions SET eid=NULL,fingerprint=NULL WHERE eid=?", eid)
        b.sql(f"DELETE FROM {b.alias}.search WHERE rowid=?", event["seq"])
        b.sql(f"DELETE FROM {b.alias}.events WHERE eid=?", eid)
        b.sql("UPDATE receipts SET signature=NULL,result=NULL WHERE result LIKE ?", "%" + eid + "%")
    if removed:
        advance(b, invalidating=True)
    return removed


@operation("withdraw", "owner", "ref", archive=True)
def withdraw(b, p):
    eid = lookup(b, p["ref"])["eid"]
    removed = expire(b, [eid])
    retire_copies(b, removed)
    return {"withdrawn": True, "physical": "pending"}


@operation("denySource", "owner", "native", archive=True)
def deny_source(b, p):
    key = native_key(b, ident(p["native"]))
    b.sql("INSERT OR IGNORE INTO suppressed VALUES(?,?,?)", b.vault["id"], "source", key)
    row = b.row("SELECT eid FROM archive.positions WHERE native=?", key)
    if row and row["eid"]:
        retire_copies(b, expire(b, [row["eid"]]))
    return {"suppressed": True}


@operation("denyPosition", "owner", "position", archive=True)
def deny_position(b, p):
    row = stream(b)
    position = integer(p["position"], 1)
    identity = mac(b.key, [row["namespace"], position])
    b.sql("INSERT OR IGNORE INTO suppressed VALUES(?,?,?)", b.vault["id"], "position", identity)
    prior = b.row("SELECT eid FROM archive.positions WHERE sid=? AND pos=?", row["sid"], position)
    if prior and prior["eid"]:
        retire_copies(b, expire(b, [prior["eid"]]))
    return {"suppressed": True}


@operation("reconcile", "capture", optional="after", feature="capture", archive=True, mutation=False)
def reconcile(b, p):
    row = b.one(
        "SELECT * FROM archive.streams WHERE namespace=?", mac(b.key, [b.vault["id"], b.session["sid"]])
    )
    positions = b.rows(
        """SELECT p.pos,p.last,CASE WHEN p.eid IS NULL THEN 'withheld' ELSE e.kind END AS status
                   FROM archive.positions p LEFT JOIN archive.events e ON e.eid=p.eid
                   WHERE p.sid=? AND p.pos>? ORDER BY p.pos LIMIT 51""",
        row["sid"],
        integer(p.get("after", 0)),
    )
    return {
        "items": positions[:50],
        "truncated": len(positions) > 50,
        "generation": row["generation"],
        "expected": row["next"],
        "closed": bool(row["closed"]),
    }


@operation("purge", "owner", archive=True)
def purge(b, p):
    removed = expire(
        b, [x["eid"] for x in b.rows("SELECT eid FROM archive.events WHERE expires<=?", b.now)]
    )
    retire_copies(b, removed)
    b.sql("DELETE FROM leases WHERE expires<=?", b.now)
    b.sql("DELETE FROM witnesses WHERE expires<=?", b.now)
    b.sql("UPDATE receipts SET signature=NULL,result=NULL WHERE expires<=?", b.now)
    for row in b.rows("SELECT id FROM snapshots WHERE vault=? AND expires<=?", b.vault["id"], b.now):
        (b.root / (row["id"] + ".backup")).unlink(missing_ok=True)
        b.sql("DELETE FROM snapshots WHERE id=?", row["id"])
    return {"purged": len(removed), "physical": "pending"}


@operation("rebuild", "owner", archive=True)
def rebuild(b, p):
    b.sql("DELETE FROM archive.search")
    count = 0
    for e in b.rows("SELECT * FROM archive.events WHERE expires>? AND hash IS NOT NULL", b.now):
        raw = body(b, e)
        if "binary" not in e["fidelity"]:
            b.sql("INSERT INTO archive.search(rowid,body) VALUES(?,?)", e["seq"], raw.decode())
            count += 1
    advance(b, invalidating=True)
    return {"indexed": count}


@operation("openStream", "capture", feature="capture", archive=True)
def open_stream(b, p):
    row = stream(b)
    return {"stream": row["sid"], "generation": row["generation"], "next": row["next"]}


@operation("sealStream", "capture", "native", "position generation", feature="capture", archive=True)
def seal(b, p):
    return append(b, "end", "host", p, {}, native=ident(p["native"]))


def retire_copies(b, removed):
    if not b.vault["owner"] or not removed:
        return
    from publication import revoke_copies

    revoke_copies(b, removed)
