"""Versioned local registry. Workstream attempts, eligibility and history are distinct."""

from pathlib import Path
import base64
import difflib
import os

from actions import safe_text, target
from common import (
    array,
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
from review import index_reference, notify, validate_delta, visible_exchange
from storage import inspect_text

SUITE = "json-fields.v1"


def file_bytes(b, relative):
    base = Path(b.project["worktree"])
    path = base / target(relative)
    require(path.resolve() == path and path.is_file() and path.stat().st_size <= 1024 * 1024, "UNAVAILABLE")
    with path.open("rb") as f:
        data = f.read((1 << 20) + 1)
    require(len(data) <= 1 << 20, "LIMIT")
    return data


def family(b, name, publish=False):
    row = b.one("SELECT * FROM families WHERE id=?", ident(name))
    if publish:
        require(b.actor == row["owner"] or b.actor in decode(row["publishers"]), "UNAVAILABLE")
    return row


def edition(b, eid, current=False):
    e = b.one("SELECT * FROM editions WHERE id=?", ident(eid))
    require(e["body"] is not None and digest(e["body"]) == e["digest"], "UNAVAILABLE")
    if current:
        require(not b.row("SELECT id FROM controls WHERE kind='withdraw' AND edition=?", eid), "WITHDRAWN")
    return e


def head(b, name, track):
    return b.row(
        """SELECT * FROM controls WHERE family=? AND track=? AND kind='publish'
                    ORDER BY serial DESC LIMIT 1""",
        name,
        ident(track),
    )


def binding(b, work, operator=False):
    row = b.one("SELECT * FROM tasks WHERE task=?", ident(work))
    require(row["owner"] == b.actor or (operator and "operator" in b.roles), "UNAVAILABLE")
    return row


def pointer(b, work):
    return b.row("SELECT * FROM pointers WHERE work=? ORDER BY generation DESC LIMIT 1", work)


@operation("family", "operator", "family owner suite", "publishers watch", feature="registry")
def register(b, p):
    require(p["suite"] == SUITE, "UNSUPPORTED")
    name = ident(p["family"])
    watch = target(p["watch"]) if p.get("watch") else None
    if watch:
        b.sql("INSERT INTO watches VALUES(?,?,0,NULL)", name, digest(file_bytes(b, watch)))
    b.sql(
        "INSERT INTO families(id,owner,publishers,suite,watch) VALUES(?,?,?,?,?)",
        name,
        ident(p["owner"]),
        encode(array(p.get("publishers", []))),
        SUITE,
        watch,
    )
    return {"family": name, "serial": 0}


@operation(
    "stageEdition",
    "publisher",
    "family edition text semantics vectors",
    "parent dependencies media",
    feature="registry",
)
def stage(b, p):
    fam = family(b, p["family"], True)
    parent = p.get("parent")
    if parent:
        require(edition(b, parent)["family"] == fam["id"])
    content = inspect_text(label(p["text"], 1 << 20)).encode()
    media = p.get("media", "text/plain")
    require(media == "text/plain", "UNSUPPORTED")
    pins = p.get("dependencies", {})
    require(isinstance(pins, dict) and len(pins) <= 64)
    for name, eid in pins.items():
        require(edition(b, eid, True)["family"] == ident(name) and name != fam["id"], "MIXED_PINS")
    vectors = p["vectors"]
    require(isinstance(vectors, dict) and 0 < len(vectors) <= 32)
    for key, expected in vectors.items():
        ident(key)
        require(type(expected) in (int, float, str, bool))
        if isinstance(expected, str):
            safe_text(expected)
    b.sql(
        "INSERT INTO editions VALUES(?,?,?,?,?,?,?,?,?,?)",
        ident(p["edition"]),
        fam["id"],
        parent,
        content,
        digest(content),
        media,
        encode(pins),
        safe_text(p["semantics"]),
        encode(vectors),
        b.now,
    )
    return {"edition": p["edition"], "digest": digest(content), "size": len(content)}


def proposal_control(b, p):
    fam = family(b, p["family"], True)
    require(fam["serial"] == integer(p["expectedSerial"]), "HEAD_MOVED")
    selected = edition(b, p["edition"], True)
    require(selected["family"] == fam["id"], "MIXED_PINS")
    track = ident(p.get("track", "stable"))
    prior = head(b, fam["id"], track)
    return fam, selected, track, prior, validate_delta(p)


PUBLISH_FIELDS = "family edition expectedSerial summary"
PUBLISH_OPTS = "track severity opening properties assumptions extra scopes originTask"


@operation("proposeChange", "publisher", PUBLISH_FIELDS, PUBLISH_OPTS, feature="registry")
def propose_change(b, p):
    fam, artifact, track, prior, delta = proposal_control(b, p)
    proposal = uid()
    b.sql(
        "INSERT INTO proposals VALUES(?,?,?,'proposed',NULL)",
        proposal,
        digest([delta, track, fam["serial"]]),
        b.actor,
    )
    return notify(
        b,
        delta,
        proposal,
        severity=p.get("severity", "advisory"),
        opening=p.get("opening"),
        proposal=proposal,
    )


@operation("abandonProposal", "publisher", "proposal", feature="registry")
def abandon(b, p):
    require(
        b.sql(
            """UPDATE proposals SET state='abandoned' WHERE id=? AND issuer=?
                   AND state='proposed'""",
            ident(p["proposal"]),
            b.actor,
        ).rowcount,
        "UNAVAILABLE",
    )
    return {"state": "abandoned"}


@operation("publish", "publisher", PUBLISH_FIELDS, PUBLISH_OPTS + " proposal", feature="registry")
def publish(b, p):
    fam, artifact, track, prior, delta = proposal_control(b, p)
    proposal = p.get("proposal")
    publication = uid()
    change = publication
    if proposal:
        row = b.one(
            "SELECT * FROM proposals WHERE id=? AND issuer=? AND state='proposed'", ident(proposal), b.actor
        )
        same = row["fingerprint"] == digest([delta, track, fam["serial"]])
        b.sql(
            "UPDATE proposals SET state=?,publication=? WHERE id=?",
            "shipped" if same else "changed",
            publication,
            proposal,
        )
        if same:
            change = proposal
            b.sql(
                "UPDATE changes SET happened=?,serial=?,severity=? WHERE id=?",
                b.now,
                fam["serial"] + 1,
                p.get("severity", "advisory"),
                proposal,
            )
    serial = fam["serial"] + 1
    b.sql("UPDATE families SET serial=? WHERE id=?", serial, fam["id"])
    b.sql(
        "INSERT INTO controls VALUES(?,?,?,?,?,?,?,?,?,?)",
        publication,
        fam["id"],
        serial,
        "publish",
        track,
        artifact["id"],
        prior and prior["id"],
        b.actor,
        b.now,
        delta["summary"],
    )
    if fam["watch"]:
        current = digest(file_bytes(b, fam["watch"]))
        require(current == artifact["digest"], "DRIFT")
        b.sql("UPDATE watches SET digest=?,change_id=NULL WHERE family=?", current, fam["id"])
    contact = notify(
        b,
        delta,
        change,
        severity=p.get("severity", "advisory"),
        serial=serial,
        opening=p.get("opening"),
        proposal=proposal,
    )
    return {"publication": publication, "serial": serial, "edition": artifact["id"], **contact}


@operation(
    "control", "publisher", "family edition expectedSerial kind summary", "track", feature="registry"
)
def control(b, p):
    fam, artifact, track, prior, delta = proposal_control(b, p)
    require(b.actor == fam["owner"], "UNAVAILABLE")
    require(p["kind"] in {"withdraw", "require"})
    require(
        b.row("SELECT id FROM controls WHERE edition=? AND kind='publish'", artifact["id"]), "UNAVAILABLE"
    )
    cid, serial = uid(), fam["serial"] + 1
    b.sql("UPDATE families SET serial=? WHERE id=?", serial, fam["id"])
    b.sql(
        "INSERT INTO controls VALUES(?,?,?,?,?,?,?,?,?,?)",
        cid,
        fam["id"],
        serial,
        p["kind"],
        track,
        artifact["id"],
        prior and prior["id"],
        b.actor,
        b.now,
        delta["summary"],
    )
    return {"serial": serial, **notify(b, delta, cid, serial=serial, severity="blocking")}


@operation("inspect", "publisher review verify", "edition", feature="registry", mutation=False)
def inspect(b, p):
    e = edition(b, p["edition"])
    history = b.rows("SELECT * FROM controls WHERE family=? ORDER BY serial", e["family"])
    require(
        b.actor == family(b, e["family"])["owner"] or any(c["edition"] == e["id"] for c in history),
        "UNAVAILABLE",
    )
    content = e.pop("body")
    return {"items": [{**e, "text": content.decode(), "size": len(content)}], "history": history}


@operation("compare", "publisher review verify", "before after", feature="registry", mutation=False)
def compare(b, p):
    left, right = [inspect(b, {"edition": p[key]})["items"][0] for key in ("before", "after")]
    require(left["family"] == right["family"])
    tests = b.rows(
        """SELECT * FROM comparisons WHERE (producer=? AND consumer=?)
                      OR (producer=? AND consumer=?) ORDER BY at""",
        left["id"],
        right["id"],
        right["id"],
        left["id"],
    )
    return {
        "diff": list(difflib.unified_diff(left["text"].splitlines(), right["text"].splitlines())),
        "dependencies": [decode(e["pins"]) for e in (left, right)],
        "semantics": [e["semantics"] for e in (left, right)],
        "directions": [
            {
                "producer": x,
                "consumer": y,
                "result": next(
                    (r["result"] for r in reversed(tests) if (x, y) == (r["producer"], r["consumer"])),
                    "unknown",
                ),
            }
            for x, y in [(left["id"], right["id"]), (right["id"], left["id"])]
        ],
    }


@operation("compatibility", "verify", "producer consumer output", feature="registry")
def compatibility(b, p):
    producer = edition(b, p["producer"], True)
    consumer = edition(b, p["consumer"], True)
    data = decode(file_bytes(b, p["output"]))
    require(data.get("inputDigest") == producer["digest"], "UNVERIFIED")
    outcome = "compatible" if matches(data, consumer) else "incompatible"
    rid = uid()
    b.sql(
        "INSERT INTO comparisons VALUES(?,?,?,?,?,?,?)",
        rid,
        producer["id"],
        consumer["id"],
        SUITE,
        outcome,
        b.actor,
        b.now,
    )
    return {"comparison": rid, "result": outcome}


def resolve_all(b, p):
    task = binding(b, p["work"])
    require(task["lease"] > b.now, "FENCED")
    roots = p["roots"]
    require(isinstance(roots, list) and 0 < len(roots) <= 64)
    pins = {}
    visiting = set()

    def visit(name, chosen, track="stable", serial=None):
        fam = family(b, name)
        if serial is not None:
            require(fam["serial"] == integer(serial), "HEAD_MOVED")
        latest = head(b, name, track)
        require(latest, "UNAVAILABLE")
        if not chosen:
            require(serial is not None)
            chosen = latest["edition"]
        require(name not in visiting, "MIXED_PINS")
        if name in pins:
            require(pins[name]["edition"] == chosen and pins[name]["track"] == track, "MIXED_PINS")
            return
        require(len(pins) < 128, "LIMIT")
        e = edition(b, chosen, True)
        require(e["family"] == name, "MIXED_PINS")
        published = b.one(
            """SELECT * FROM controls WHERE edition=? AND kind='publish' AND track=?
                           ORDER BY serial DESC LIMIT 1""",
            chosen,
            track,
        )
        deps = decode(e["pins"])
        pins[name] = {
            "family": name,
            "edition": chosen,
            "publication": published["id"],
            "track": track,
            "serial": fam["serial"],
            "digest": e["digest"],
            "size": len(e["body"]),
            "dependencies": deps,
            "suite": fam["suite"],
        }
        visiting.add(name)
        for dep, eid in sorted(deps.items()):
            visit(dep, eid)
        visiting.remove(name)

    seen = set()
    for root in roots:
        fields(root, "family", "track edition serial")
        name = ident(root["family"])
        require(name not in seen, "MIXED_PINS")
        seen.add(name)
        visit(name, root.get("edition"), ident(root.get("track", "stable")), root.get("serial"))
    require("tree" in b.scope and "environment" in b.scope, "INCOMPLETE")
    active = pointer(b, task["task"])
    require((active and active["run"]) == p.get("parent"), "FENCED")
    return {
        "schema": "uc.run/1",
        "project": b.project["id"],
        "work": task["task"],
        "owner": b.actor,
        "parent": p.get("parent"),
        "generation": task["generation"],
        "roots": sorted(roots, key=lambda r: r["family"]),
        "pins": [pins[k] for k in sorted(pins)],
        "tree": b.scope["tree"],
        "environment": b.scope["environment"],
        "worktree": mac(b.key, b.project["worktree"]),
        "policy": b.identity["epoch"],
    }


@operation("resolve", "review", "work roots", "parent", feature="registry", mutation=False)
def resolve(b, p):
    return {"preview": resolve_all(b, p)}


@operation("seal", "review", "work roots", "parent", feature="registry")
def seal(b, p):
    m = resolve_all(b, p)
    run = m["run"] = uid()
    signature = digest(m)
    b.sql(
        "INSERT INTO runs VALUES(?,?,?,?,?,?,?)",
        run,
        m["work"],
        m["parent"],
        encode(m),
        signature,
        b.actor,
        b.now,
    )
    for pin in m["pins"]:
        b.sql(
            "INSERT INTO dependencies VALUES(?,?,?,?,?,?)",
            run,
            pin["family"],
            pin["edition"],
            b.actor,
            m["work"],
            m["generation"],
        )
        index_reference(b, m["work"], pin["family"], "sealed input", pin["edition"], "pinned", run, run)
    return {
        "run": run,
        "digest": signature,
        "manifest": m,
        "contractRefs": [x["family"] for x in m["pins"]],
    }


def read_manifest(b, run):
    r = b.one("SELECT * FROM runs WHERE id=?", ident(run))
    m = decode(r["manifest"])
    require(digest(m) == r["digest"] and m["project"] == b.project["id"], "UNAVAILABLE")
    return r, m


def validate_pins(b, manifest):
    for pin in manifest["pins"]:
        artifact = edition(b, pin["edition"], True)
        require(
            artifact["digest"] == pin["digest"]
            and len(artifact["body"]) == pin["size"]
            and decode(artifact["pins"]) == pin["dependencies"],
            "UNAVAILABLE",
        )
        fix = b.row(
            """SELECT * FROM controls WHERE family=? AND kind='require' AND track=?
                      ORDER BY serial DESC LIMIT 1""",
            pin["family"],
            pin["track"],
        )
        if fix:
            require(fix["edition"] == pin["edition"], "FIX_REQUIRED")


def require_active(b, p, verifier=False):
    row, m = read_manifest(b, p["run"])
    work = b.one("SELECT * FROM tasks WHERE task=?", row["work"])
    require(
        work["owner"] == row["owner"] and work["generation"] == m["generation"] and work["lease"] > b.now,
        "FENCED",
    )
    if not verifier:
        require(row["owner"] == b.actor, "UNAVAILABLE")
    current = pointer(b, row["work"])
    require(current and row["id"] == current["run"] and current["attempt"] == p["attempt"], "FENCED")
    require(row["digest"] == p["manifest"], "MIXED_PINS")
    require(
        m["tree"] == b.scope.get("tree")
        and m["environment"] == b.scope.get("environment")
        and mac(b.key, b.project["worktree"]) == m["worktree"]
        and m["policy"] == b.identity["epoch"],
        "DRIFT",
    )
    validate_pins(b, m)
    return m


@operation("adopt", "review", "run generation", "restart", feature="registry")
def adopt(b, p):
    row, m = read_manifest(b, p["run"])
    work = binding(b, m["work"])
    prior = pointer(b, m["work"])
    generation = integer(p["generation"])
    require(
        (prior["generation"] if prior else 0) == generation
        and work["generation"] == m["generation"]
        and row["owner"] == b.actor
        and work["lease"] > b.now,
        "FENCED",
    )
    previous_run = prior["run"] if prior else None
    require((row["id"] if p.get("restart") else m["parent"]) == previous_run, "FENCED")
    validate_pins(b, m)
    old = read_manifest(b, previous_run)[1] if previous_run else {"pins": []}

    def baseline(pin):
        return pin["edition"], pin["digest"], pin["dependencies"], pin["suite"]

    old_by_name = {pin["family"]: baseline(pin) for pin in old["pins"]}
    changes = {pin["family"] for pin in m["pins"] if old_by_name.get(pin["family"]) != baseline(pin)}
    changes.update(set(old_by_name) - {x["family"] for x in m["pins"]})
    if previous_run and (old["environment"], old["tree"]) != (m["environment"], m["tree"]):
        changes.update(old_by_name)
    while True:
        added = {pin["family"] for pin in m["pins"] if set(pin["dependencies"]) & changes} - changes
        if not added:
            break
        changes.update(added)
    attempt = uid()
    b.sql(
        "INSERT INTO pointers VALUES(?,?,?,?,?,?)",
        m["work"],
        generation + 1,
        row["id"],
        attempt,
        b.actor,
        b.now,
    )
    return {
        "run": row["id"],
        "attempt": attempt,
        "generation": generation + 1,
        "recheck": sorted(changes),
        "reuseRequiresAttestation": sorted(set(old_by_name) - changes),
    }


@operation("manifest", "review verify host", "run", feature="registry", mutation=False)
def manifest(b, p):
    row, m = read_manifest(b, p["run"])
    require(row["owner"] == b.actor or "verify" in b.roles, "UNAVAILABLE")
    return {"manifest": m, "digest": row["digest"], "current": pointer(b, row["work"])}


RUN = "run attempt manifest"


@operation("attestConsumption", "host", RUN + " observed", feature="registry")
def attest(b, p):
    m = require_active(b, p)
    expected = {x["edition"]: x["digest"] for x in m["pins"]}
    require(p["observed"] == expected, "MIXED_PINS")
    receipts = []
    for pin in m["pins"]:
        cid = uid()
        b.sql(
            "INSERT INTO consumption VALUES(?,?,?,?,?,?,?,?)",
            cid,
            m["run"],
            p["attempt"],
            pin["edition"],
            pin["digest"],
            b.actor,
            b.grant["id"],
            b.now,
        )
        index_reference(
            b, m["work"], pin["family"], "loaded artifact", pin["edition"], "consumed", cid, m["run"]
        )
        receipts.append(cid)
    return {"consumed": receipts}


@operation("checkReferences", "review operator", "work", feature="registry")
def check_references(b, p):
    task = binding(b, p["work"], True)
    refs = b.rows("SELECT * FROM xrefs WHERE task=? AND active=1 ORDER BY family,created", task["task"])
    items = []
    for x in refs:
        fam = family(b, x["family"])
        controls = b.rows(
            "SELECT * FROM controls WHERE family=? AND serial>? ORDER BY serial", fam["id"], x["checked"]
        )
        require(x["checked"] + len(controls) == fam["serial"], "INCOMPLETE")
        for ix, control_row in enumerate(controls, 1):
            require(x["checked"] + ix == control_row["serial"], "INCOMPLETE")
            prior = b.row(
                "SELECT * FROM changes WHERE family=? AND serial=?", fam["id"], control_row["serial"]
            )
            delta = (
                decode(prior["delta"])
                if prior
                else validate_delta(
                    {
                        "family": fam["id"],
                        "summary": control_row["reason"],
                        "edition": control_row["edition"],
                    }
                )
            )
            notify(
                b,
                delta,
                prior["id"] if prior else control_row["id"],
                serial=control_row["serial"],
                producer=control_row["issuer"],
            )
        drift = None
        if fam["watch"]:
            watch = b.one("SELECT * FROM watches WHERE family=?", fam["id"])
            actual = digest(file_bytes(b, fam["watch"]))
            if watch["digest"] != actual:
                drift = uid()
                delta = validate_delta(
                    {"family": fam["id"], "summary": "Observed input changed outside publication"}
                )
                notify(b, delta, drift, severity="blocking", producer=fam["owner"])
                b.sql(
                    "UPDATE watches SET changed=changed+1,digest=?,change_id=? WHERE family=?",
                    actual,
                    drift,
                    fam["id"],
                )
            else:
                drift = watch["change_id"]
        latest = head(b, x["family"], "stable")
        reviewed = x["reviewed"]
        while reviewed < fam["serial"] and b.row(
            "SELECT 1 FROM reviewed WHERE task=? AND family=? AND serial=? AND generation=?",
            task["task"],
            x["family"],
            reviewed + 1,
            task["generation"],
        ):
            reviewed += 1
        b.sql("UPDATE xrefs SET checked=?,reviewed=? WHERE id=?", fam["serial"], reviewed, x["id"])
        items.append(
            {
                "xref": x["id"],
                "loaded": x["edition"] if x["basis"] == "consumed" else None,
                "used": x["edition"],
                "available": latest and latest["edition"],
                "checked": fam["serial"],
                "reviewed": reviewed,
                "changes": [c["id"] for c in controls],
                "drift": drift,
                "sourceCoverage": "latest bytes only" if fam["watch"] else "registry",
            }
        )
    return {
        "references": items,
        "pending": [
            x["id"]
            for x in b.rows("SELECT id FROM exchanges WHERE task=? AND status!='resolved'", task["task"])
        ],
    }


@operation("disposition", "review operator", "exchange decision reason", feature="review")
def disposition(b, p):
    ex = visible_exchange(b, p["exchange"])
    require(ex["owner"] == b.actor or "operator" in b.roles, "UNAVAILABLE")
    require(p["decision"] in {"keep", "adopt", "retire", "not_applicable", "ruling"})
    require(p["decision"] != "ruling" or "operator" in b.roles, "UNAVAILABLE")
    require(
        p["decision"] == "ruling"
        or not b.row(
            """SELECT 1 FROM offers WHERE exchange=? AND generation=?
            AND replaced_by IS NULL AND accepted IS NULL""",
            ex["id"],
            ex["generation"],
        ),
        "UNRESOLVED",
    )
    require(
        not b.row("SELECT id FROM requests WHERE exchange=? AND ack IS NULL AND retired=0", ex["id"]),
        "UNRESOLVED",
    )
    change = b.one("SELECT * FROM changes WHERE id=?", ex["change_id"])
    if change["serial"]:
        b.sql(
            "INSERT OR IGNORE INTO reviewed VALUES(?,?,?,?,?)",
            ex["task"],
            change["family"],
            change["serial"],
            ex["generation"],
            label(p["reason"]),
        )
    rid = uid()
    b.sql(
        "INSERT INTO handoffs VALUES(?,?,?,?,?,?)",
        rid,
        ex["id"],
        b.actor,
        label(p["reason"]),
        p["decision"],
        b.now,
    )
    b.sql("UPDATE exchanges SET disposition=?,status='resolved' WHERE id=?", p["decision"], ex["id"])
    return {"disposition": rid}


def matches(data, artifact):
    return isinstance(data, dict) and all(
        key in data and encode(data[key]) == encode(expected)
        for key, expected in decode(artifact["vectors"]).items()
    )


def fence(b, m, attempt):
    loaded = {
        row["edition"]: row["digest"]
        for row in b.rows(
            "SELECT * FROM consumption WHERE run=? AND attempt=? AND actor=?", m["run"], attempt, m["owner"]
        )
    }
    require(loaded == {x["edition"]: x["digest"] for x in m["pins"]}, "UNVERIFIED")
    pins = {pin["family"]: pin["edition"] for pin in m["pins"]}
    work = b.one("SELECT * FROM tasks WHERE task=?", m["work"])
    require(set(pins) <= set(decode(work["families"])), "INCOMPLETE")
    for x in b.rows(
        "SELECT * FROM xrefs WHERE task=? AND active=1 AND basis='declared' AND created>=?",
        m["work"],
        b.one("SELECT made FROM runs WHERE id=?", m["run"])["made"],
    ):
        require(pins.get(x["family"]) == x["edition"], "MIXED_PINS")
    require(
        not b.row("SELECT * FROM exchanges WHERE task=? AND status!='resolved'", m["work"]), "UNRESOLVED"
    )
    position = []
    for pin in m["pins"]:
        fam = family(b, pin["family"])
        if fam["watch"]:
            require(digest(file_bytes(b, fam["watch"])) == pin["digest"], "DRIFT")
        position.append([fam["id"], fam["serial"]])
    return digest([position, attempt, b.identity["epoch"], work["generation"], work["lease"]])


@operation("verifyOutput", "verify", RUN + " path reads governance impacts", feature="registry")
def verify(b, p):
    m = require_active(b, p, verifier=True)
    require(b.actor != m["owner"], "UNVERIFIED")
    proof_fence = fence(b, m, p["attempt"])
    require(
        p["reads"] == {x["edition"]: x["digest"] for x in m["pins"]} and p["impacts"] == [], "UNVERIFIED"
    )
    require(p["governance"] == "checked", "UNVERIFIED")
    governance = p["governance"]
    raw = file_bytes(b, p["path"])
    output = decode(raw)
    for pin in m["pins"]:
        require(matches(output, edition(b, pin["edition"], True)), "UNVERIFIED")
    evidence = {
        "schema": "uc.acceptance/1",
        "manifest": p["manifest"],
        "output": digest(raw),
        "reads": p["reads"],
        "suite": SUITE,
        "witness": b.actor,
        "grant": b.grant["id"],
        "governance": governance,
        "path": p["path"],
        "attempt": p["attempt"],
        "run": p["run"],
    }
    proof = uid()
    b.sql(
        "INSERT INTO proofs VALUES(?,?,?,?,?,?,?,?)",
        proof,
        p["run"],
        p["attempt"],
        b.actor,
        digest(raw),
        encode(evidence),
        proof_fence,
        min(b.grant["expires"], b.now + 30000),
    )
    return {"proof": proof, "contractEvidence": evidence}


@operation("commitAcceptance", "review", RUN + " proof", feature="registry")
def commit_acceptance(b, p):
    m = require_active(b, p)
    proof = b.one(
        "SELECT * FROM proofs WHERE id=? AND run=? AND attempt=?", ident(p["proof"]), p["run"], p["attempt"]
    )
    evidence = decode(proof["evidence"])
    b.one(
        """SELECT g.id FROM grants g JOIN sessions s ON s.sid=g.sid
             WHERE g.id=? AND g.enabled=1 AND s.active=1 AND g.expires>? AND s.expires>?""",
        evidence["grant"],
        b.now,
        b.now,
    )
    require(
        proof["valid_until"] > b.clock()
        and proof["fence"] == fence(b, m, p["attempt"])
        and digest(file_bytes(b, evidence["path"])) == proof["output"],
        "FENCED",
    )
    aid = uid()
    b.sql("INSERT INTO accepted VALUES(?,?,?,?)", aid, proof["id"], proof["evidence"], b.now)
    return {"acceptance": aid, "output": {"contractEvidence": evidence}, "authority": "local only"}
