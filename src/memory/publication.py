"""Same-device publication to one explicitly designated common audience.
Use one attached transaction in place of an offline outbox. No remote replicas."""

from contextlib import contextmanager
from base64 import b64encode

from common import decode, fields, ident, mac, operation, require
from storage import append, attach_file, body, check_identity, eid_of, expire, lookup, ref


@contextmanager
def peer(b, name):
    require(b.vault["owner"] and b.alias == "archive", "UNAVAILABLE")
    target = b.one("SELECT * FROM vaults WHERE name=? AND owner IS NULL AND active=1", name)
    if not getattr(b, "peer", None):
        attach_file(b, target, "peer")
        b.peer = target["id"]
    require(target["id"] == b.peer, "UNAVAILABLE")
    old = b.vault, b.classes, b.alias
    try:
        b.vault, b.classes, b.alias = target, decode(target["classes"]), "peer"
        check_identity(b, target)
        yield target
    finally:
        b.vault, b.classes, b.alias = old


def publish(b, address, destination):
    require({"team", "publish"} <= b.features, "UNSUPPORTED")
    row = lookup(b, address)
    source = b.vault["id"]
    # No automatic disclosure of arbitrary support graphs, private IDs or links.
    require(
        row["kind"] not in {"claim", "challenge", "correction", "curated", "declaration"}
        and not b.row("SELECT 1 FROM archive.links WHERE source=?", row["eid"]),
        "UNAVAILABLE",
    )
    meta = decode(row["meta"])
    require(not (meta.keys() & {"origin", "prior", "basis"}), "UNAVAILABLE")
    source_stream = b.one("SELECT * FROM archive.streams WHERE sid=?", row["sid"])
    require(source_stream["namespace"] == mac(b.key, [source, b.session["sid"]]), "UNAVAILABLE")
    data = None if row["hash"] is None else body(b, row)
    payload = None
    if data is not None:
        # Convert stored media labels back to the wire vocabulary. Older
        # partial_binary rows lack a redaction marker and must stay partial.
        fidelity = row["fidelity"]
        binary = fidelity in {"binary", "partial_binary"}
        if fidelity == "binary":
            fidelity = "exact"
        elif fidelity == "partial_binary":
            fidelity = "redacted" if meta.pop("redacted", False) else "partial"
        payload = {
            "encoding": "base64" if binary else "text",
            "value": b64encode(data).decode() if binary else data.decode(),
            "fidelity": fidelity,
        }
    params = {
        key: row[key] for key in ("observed", "turn", "step", "call", "action") if row[key] is not None
    }
    with peer(b, destination) as dest:
        prior = b.row(
            "SELECT * FROM releases WHERE source=? AND event=? AND destination=?",
            source,
            row["eid"],
            dest["id"],
        )
        if prior:
            published = ref(b, prior["copy"])
            lookup(b, published)
            return published
        receipt = append(
            b,
            row["kind"],
            row["role"],
            params,
            meta,
            payload=payload,
            native=["copy", source, row["eid"]],
            duration=row["expires"] - b.now,
        )
        b.sql(
            "INSERT INTO releases VALUES(?,?,?,?,?)",
            source,
            row["eid"],
            dest["id"],
            eid_of(b, receipt["ref"]),
            b.now,
        )
        return receipt["ref"]


def standing(b, receipt):
    if b.vault["standing"] and "publish" in b.features and "team" in b.features:
        rule = decode(b.vault["standing"])
        if receipt.get("kind") in rule["kinds"]:
            receipt["published"] = publish(b, receipt["ref"], rule["destination"])
    return receipt


def revoke_copies(b, removed):
    source = b.vault["id"]
    copies = b.rows(
        """SELECT r.event,r.copy,v.name FROM releases r JOIN vaults v ON v.id=r.destination
                       WHERE r.source=?""",
        source,
    )
    selected = [row for row in copies if row["event"] in removed]
    if selected:
        with peer(b, selected[0]["name"]):
            expire(b, [row["copy"] for row in selected])


@operation("publishEvidence", "owner", "ref destination", feature="publish", archive=True)
def release(b, p):
    name = ident(p["destination"])
    require(
        name == (decode(b.vault["standing"])["destination"] if b.vault["standing"] else "project"),
        "UNAVAILABLE",
    )
    return {"published": publish(b, p["ref"], name)}
