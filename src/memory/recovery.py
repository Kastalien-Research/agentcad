"""A local restore never restores the authority. Missing later durable facts
must be reconciled separately. A restore cannot silently discard them."""

import os

from common import DAY, digest, ident, mac, operation, require, uid
from storage import advance, expire, rebuild, retire_copies


@operation("snapshot", "owner", archive=True)
def snapshot(b, p):
    require(hasattr(b.db, "serialize"), "UNSUPPORTED")
    data = b.db.serialize(name="archive")
    require(len(data) <= 128 * (1 << 20), "LIMIT")
    root = b.root
    sid = uid()
    with os.fdopen(
        os.open(root / (sid + ".backup"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
    ) as backup:
        backup.write(data)
        backup.flush()
        os.fsync(backup.fileno())
    signature = mac(b.key, [b.vault["id"], b.vault["incarnation"], digest(data)])
    b.sql(
        "INSERT INTO snapshots VALUES(?,?,?,?,?)",
        sid,
        b.vault["id"],
        b.vault["incarnation"],
        signature,
        min(b.now + DAY, b.valid_until),
    )
    return {"snapshot": sid}


@operation("restore", "owner", "snapshot", archive=True)
def restore(b, p):
    v = b.vault
    snap = b.one(
        "SELECT * FROM snapshots WHERE id=? AND vault=? AND expires>?", ident(p["snapshot"]), v["id"], b.now
    )
    source = b.root / (snap["id"] + ".backup")
    require(not source.is_symlink() and source.stat().st_size <= 128 * (1 << 20), "UNAVAILABLE")
    expected = mac(b.key, [v["id"], snap["incarnation"], digest(source.read_bytes())])
    require(snap["signature"] == expected, "UNAVAILABLE")
    b.sql("ATTACH DATABASE ? AS repair", source.as_uri() + "?mode=ro&immutable=1")
    b.repair = True
    require(
        b.sql("PRAGMA repair.quick_check").fetchone()[0] == "ok"
        and not b.row("PRAGMA repair.foreign_key_check"),
        "UNAVAILABLE",
    )
    old = b.one("SELECT * FROM repair.identity")
    require(old["id"] == v["id"] and old["incarnation"] == snap["incarnation"], "UNAVAILABLE")
    require(
        not b.row(
            """SELECT 1 FROM admissions a WHERE vault=? AND expires>? AND NOT EXISTS(
                     SELECT 1 FROM repair.events e WHERE e.eid=a.eid)""",
            v["id"],
            b.now,
        ),
        "RESYNC",
    )
    # All installs and purges remain uncommitted until the independent fences,
    # foreign keys and admitted bytes have been checked.
    for name in ("links", "parts", "events", "positions", "streams", "veto", "search"):
        b.sql(f"DELETE FROM archive.{name}")
    for name in ("streams", "positions", "events", "parts", "links"):
        b.sql(f"INSERT INTO archive.{name} SELECT * FROM repair.{name}")
    b.sql("INSERT INTO archive.veto SELECT eid,reason FROM vetoes WHERE vault=?", v["id"])
    removed = b.rows(
        """SELECT e.eid FROM archive.events e WHERE expires<=? OR EXISTS(
                      SELECT 1 FROM suppressed s WHERE s.vault=? AND s.category='event' AND s.identity=e.eid)
                      OR EXISTS(SELECT 1 FROM archive.positions p JOIN suppressed s ON p.native=s.identity
                                WHERE s.vault=? AND s.category='source' AND p.eid=e.eid)""",
        b.now,
        v["id"],
        v["id"],
    )
    b.sql("UPDATE archive.identity SET checkpoint=?", v["checkpoint"])
    retire_copies(b, expire(b, [x["eid"] for x in removed]))
    b.sql("UPDATE archive.streams SET generation=generation+1")
    b.sql("UPDATE feeds SET generation=generation+1,expires=0 WHERE issuer=?", v["id"])
    incarnation = uid()
    b.sql("UPDATE archive.identity SET incarnation=?", incarnation)
    b.sql("UPDATE vaults SET incarnation=? WHERE id=?", incarnation, v["id"])
    # Old successful replay can never grant the old handle again.
    b.sql(
        "UPDATE receipts SET result=NULL WHERE issuer IN (SELECT id FROM grants WHERE audience=?)",
        v["name"],
    )
    rebuilt = rebuild(b, {})
    require(not b.row("PRAGMA archive.foreign_key_check"), "UNAVAILABLE")
    return {"recovered": True, "incarnation": incarnation, **rebuilt}
