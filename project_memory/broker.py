"""Authenticated operation router. Optional history never opens on registry-only calls."""

import json
import threading
from collections import OrderedDict

from .authority import Authority, millis
from .events import APPROVED, LAYOUT, PROVENANCE, Vault
from .native import admit_callback
from .feedback import graph, host_packet, module_rank, packet, suggest
from .query_worker import TABLES, valid_bindings
from .registry import COMMANDS, READS, Registry, allowed
from .registry import LAYOUT as REGISTRY
from .validation import SCHEMA, Fault, bounded, canonical, digest, fields, ident, integer, opaque, require
from .views import (
    action_tables,
    coverage,
    exact,
    neighbors,
    search,
    source_links,
    sql_query,
    stream_rows,
    timeline,
    turn_page,
)

READ = {
    "describe",
    "sessions",
    "turns",
    "read",
    "search",
    "neighbors",
    "coverage",
    "sources",
    "select",
    "query",
    "state",
    "suggest",
    "moduleRank",
    "actions",
    "graph",
    "investigate",
}
REPORT = {"report", "ground", "challenge"}
LANES = {"query": "sql", "state": "derive", "graph": "derive", "moduleRank": "moduleRank"}
AGENT_OPS = (
    READ
    | {"capabilities"}
    | REPORT
    | (
        (READS | COMMANDS)
        - {
            "bridgeQueue",
            "bridgeReceipt",
            "routeStatus",
            "assign",
            "testPair",
            "attestConsumption",
            "verifyOutput",
            "commitAcceptance",
            "family",
            "probe",
            "transferProducer",
            "queueIntent",
        }
    )
)


def operations(a):
    names = {op for op in COMMANDS | READS if allowed(a, op)}
    names.add("capabilities")
    if "reader" in a.roles:
        names |= {op for op in READ if op not in LANES or LANES[op] in a.enabled}
    if "agent" in a.roles and "capture" in a.enabled and "bodies" in a.enabled:
        bodies = set(a.grant["bodies"])
        names |= bodies & {"ground", "challenge"}
        if bodies & {"claim", "observation", "correction"}:
            names.add("report")
    if "capture" in a.enabled and a.roles.intersection({"executor", "observer", "custodian"}):
        names.add("capture")
        if "observer" in a.roles and "observe" in a.enabled:
            names.add("native")
    if "custodian" in a.roles:
        names |= {"withdraw", "suppress", "sweep", "rebuild"}
        if "publish" in a.enabled:
            names.add("release")
    if "importer" in a.roles and {"journal", "capture"} <= a.enabled:
        names |= {"openImporter", "importPage"}
    if "host" in a.roles:
        if "observe" in a.enabled:
            names.add("recordExposure")
        if {"inject", "derive"} <= a.enabled:
            names.add("assemble")
    if "executor" in a.roles or "observer" in a.roles:
        names.add("checkReceipt")
        if {"pending", "capture"} <= a.enabled and "gap" in a.grant["classes"]:
            names.add("reconcile")
    return names


class Broker:
    def __init__(self, directory, clock=millis):
        self.directory, self.clock = directory, clock
        # Short-lived opaque views never leave this process. Restart returns STALE_VIEW.
        self.windows = OrderedDict()
        self.lock = threading.RLock()

    def request(self, token, cwd, req, release=None):
        fields(req, "schema requestId op params", "audience")
        require(req["schema"] == SCHEMA, "UNSUPPORTED")
        nonce, op, p = ident(req["requestId"]), ident(req["op"]), req["params"]
        require(isinstance(p, dict))
        audience = req.get("audience", "private")
        require(audience in {"private", "project"})
        with self.lock:
            a = Authority(self.directory, token, cwd, self.clock)
            try:
                enabled = operations(a)
                if op == "capabilities":
                    fields(p, "", "required")
                    require(set(bounded(p.get("required", []))) <= enabled, "UNSUPPORTED")
                    result = {
                        "ops": sorted(enabled),
                        "agentOps": sorted(enabled & AGENT_OPS),
                        "mutations": sorted((COMMANDS | REPORT) & enabled & AGENT_OPS),
                        "dest": a.grant["destination"],
                        "host": a.grant["host"],
                        "project": a.project,
                        "child": "child" in a.grant,
                        "audiences": ["private"]
                        + (["project"] if a.grant.get("projectRead") and "team" in a.enabled else []),
                        "capture": sorted(a.grant["classes"]) if "capture" in a.enabled else [],
                        "observed": [APPROVED[r] for r in sorted(a.roles) if r in APPROVED],
                        "autoDelivery": False,
                        "page": 50,
                        "span": 65536,
                        "limitations": ["observable sources only", "no inferred host receipt or authority"],
                    }
                    a.begin()
                elif op in READS | COMMANDS:
                    require(op in enabled, "UNAUTHENTICATED")
                    a.attach("registry", REGISTRY)
                    a.begin()
                    result = Registry(a).execute(op, p, nonce)
                else:
                    require(op in enabled, "UNSUPPORTED")
                    shared = audience == "project"
                    if shared:
                        require(a.grant.get("projectRead") and "team" in a.enabled, "UNAUTHENTICATED")
                        require(op in READ, "UNAUTHENTICATED")
                    if not shared:
                        a.attach("local", LAYOUT)
                    release_to_team = (
                        "publish" in a.enabled
                        and op in ({"release", "capture", "native"} | REPORT)
                        and (op == "release" or a.grant["standing"])
                    )
                    if shared or release_to_team or op in {"withdraw", "suppress", "sweep"}:
                        a.attach("team", LAYOUT)
                    if op in {"state", "suggest", "assemble", "recordExposure"} and "coordination" in a.enabled:
                        a.attach("registry", REGISTRY)
                    a.begin()
                    v = Vault(a, "team" if shared else "local")
                    team = Vault(a, "team") if not shared and "team" in a.attached else None
                    expired = v.expire()
                    if team:
                        team.expire()
                    if op in READ:
                        result = self.read(v, op, p)
                    elif op == "sweep":
                        fields(p)
                        result = {"expired": expired, "physicalErasure": "unverified"}
                    elif op in {"openImporter", "importPage"}:
                        result = self.journal(v, op, p)
                    elif op in {"assemble", "recordExposure"}:
                        result = self.exposure(v, op, p, nonce)
                    else:
                        result = self.write(v, team, op, p, nonce)
                answer = {
                    "schema": SCHEMA,
                    "requestId": nonce,
                    **({"items": result} if isinstance(result, list) else result),
                }
                require(len(canonical(answer).encode()) <= 12 << 20, "LIMIT")
                a.commit()
                if release:
                    # Serialize response with all serving-authority requests, including
                    # owner changes performed through another process.
                    a.db.execute("BEGIN IMMEDIATE")
                    a.revalidate()
                    release(answer)
                return answer
            finally:
                a.close()

    def publish_copy(self, v, team, ref):
        require(team and team.schema == "team", "UNAVAILABLE")
        existing = v.a.db.execute(
            "SELECT copy FROM copies WHERE origin=? AND ref=? AND destination=?", (v.name, ref, team.name)
        ).fetchone()
        if existing:
            return team.get(existing[0])["ref"]
        row = v.get(ref)
        require(
            row["sid"] == v.stream(row["provenance"], True)["sid"] and row["kind"] != "binary", "UNAVAILABLE"
        )
        data = json.loads(row["data"])
        if row["kind"] in {"ground", "claim", "proposal"}:
            require(not v.sql("SELECT 1 FROM #veto WHERE ref=?", ref).fetchone(), "UNAVAILABLE")
        metadata_only = row["size"] is None and set(data) <= {"witness"}
        require(
            row["kind"] in v.a.grant["classes"]
            and (metadata_only or row["kind"] in v.a.grant["bodies"] and "bodies" in v.a.enabled),
            "UNAVAILABLE",
        )
        translated, spans = [], {}
        for relation, target in v.sql("SELECT relation,target FROM #edges WHERE source=?", ref):
            mapped = v.a.db.execute(
                "SELECT copy FROM copies WHERE origin=? AND ref=? AND destination=?",
                (v.name, target, team.name),
            ).fetchone()
            require(mapped, "INCOMPLETE")
            team.get(mapped[0])
            translated.append((relation, mapped[0]))
            if target in data.get("spans", {}):
                spans[mapped[0]] = data["spans"][target]
        if "spans" in data:
            data["spans"] = spans
        dest = {"kind": row["kind"], "observedAt": row["observed"], "turn": row["turn"]}
        for key in ["step", "action", "call"]:
            if row[key]:
                dest[key] = row[key]
        if row["kind"] == "gap":
            dest["count"] = row["end_pos"] - row["pos"] + 1
        if row["size"] is not None:
            dest["text"] = v.bytes(row).decode()
            dest["fidelity"] = row["fidelity"]
        record = team.append(
            dest,
            v.a.key("publish", ref),
            row["provenance"],
            imported=v.a.key("published", row["source"]),
            translated=(data, translated),
            expiry=row["expires"],
        )
        v.a.db.execute("INSERT INTO copies VALUES(?,?,?,?)", (v.name, ref, team.name, record["ref"]))
        return record["ref"]

    def write(self, v, team, op, p, nonce):
        a = v.a
        if op == "reconcile":
            fields(p)
            a.gap_writer()
            a.db.execute("DELETE FROM pending WHERE expires<=?", (v.now,))
            pending = a.db.execute(
                """SELECT id FROM pending WHERE lease=? AND epoch=? AND profile=?
                                      ORDER BY rowid LIMIT 128""",
                (v.source, a.meta["epoch"], a.token),
            ).fetchall()
            gaps = 0
            for (key,) in pending:
                saved = v.sql(
                    """SELECT 1 FROM #receipts r JOIN #streams s USING(sid)
                               WHERE s.source=? AND r.nonce=?""",
                    v.source,
                    key,
                ).fetchone()
                if not saved:
                    role = "observer" if "observer" in a.roles else "executor"
                    v.append({"kind": "gap", "count": 1}, a.key("pending", key), role)
                    gaps += 1
                a.db.execute("DELETE FROM pending WHERE id=?", (key,))
            return {"reconciled": len(pending), "gaps": gaps, "morePossible": len(pending) == 128}
        if op == "release":
            fields(p, "ref")
            return {"ref": self.publish_copy(v, team, p["ref"])}
        if op == "suppress":
            fields(p, "kind sourceKey")
            source = v.native(ident(p["kind"]), ident(p["sourceKey"]))
            a.db.execute("INSERT OR IGNORE INTO denials VALUES(?,?)", (v.name, source))
            row = v.sql("SELECT ref FROM #receipts WHERE source=?", source).fetchone()
            if not row:
                return {"suppressed": True}
            op, p = "withdraw", {"ref": row[0]}
        if op == "withdraw":
            fields(p, "ref")
            refs = v.withdraw(p["ref"])
            for ref in refs:
                copy = a.db.execute(
                    "SELECT copy FROM copies WHERE origin=? AND ref=? AND destination=?",
                    (v.name, ref, team.name),
                ).fetchone()
                if copy:
                    team.withdraw(copy[0])
                    self.invalidate(team)
            if refs:
                self.invalidate(v)
            return {
                "withdrawn": True,
                "propagation": "local authority complete",
                "priorExposureRecalled": False,
            }
        if op == "checkReceipt":
            fields(p, "requestId")
            row = v.sql(
                """SELECT r.ref FROM #receipts r JOIN #events e USING(id) JOIN #streams s USING(sid)
                         WHERE s.source=? AND r.nonce=?""",
                v.source,
                a.key(v.source, ident(p["requestId"])),
            ).fetchone()
            require(row, "UNAVAILABLE")
            return {"ref": row[0]}
        if op == "rebuild":
            fields(p)
            v.sql("DELETE FROM #docs")
            for row in v.sql("SELECT * FROM #events WHERE size IS NOT NULL AND fidelity!='binary'").fetchall():
                v.sql("INSERT INTO #docs(rowid,text) VALUES(?,?)", row["id"], v.bytes(row).decode())
            v.mark()
            return {"rebuilt": True}
        witness = None
        if op == "native":
            p, witness = admit_callback(a, p, nonce)
            role = "observer"
        elif op == "report":
            require(p.get("kind") in {"claim", "observation", "correction"})
            role = "agent"
        elif op in {"ground", "challenge"}:
            require("kind" not in p)
            p = {**p, "kind": op}
            role = "agent"
        else:
            require(op == "capture")
            role = next(
                (
                    r
                    for r in ("executor", "observer", "custodian")
                    if r in a.roles and p.get("kind") in PROVENANCE[r]
                ),
                None,
            )
            require(role, "UNAUTHENTICATED")
        receipt = v.append(p, nonce, role, witness=witness)
        if team and p["kind"] in a.grant["standing"] and not receipt.get("replayed"):
            if receipt.get("fidelity") not in {"quota", "oversize", "withheld"}:
                self.publish_copy(v, team, receipt["ref"])
                receipt["publication"] = "committed"
            else:
                receipt["publication"] = "withheld"
        return receipt

    def invalidate(self, *vaults):
        names = {v.name for v in vaults}
        for key, item in list(self.windows.items()):
            if item["name"] in names:
                del self.windows[key]

    def save(self, v, **value):
        for key, item in list(self.windows.items()):
            if item["expires"] <= v.now:
                del self.windows[key]
        # Avoid private activity evicting a different audience's active tokens.
        keys = [k for k, row in self.windows.items() if row["name"] == v.name and row["reader"] == v.a.token]
        if len(keys) >= 32:
            del self.windows[keys[0]]
        handle = opaque()
        self.windows[handle] = {
            **value,
            "name": v.name,
            "reader": v.a.token,
            "incarnation": v.incarnation,
            "retention": v.retention,
            "policy": v.a.meta["epoch"],
            "expires": min(v.now + 60000, v.a.expires),
        }
        return handle

    def saved(self, v, handle):
        item = self.windows.get(ident(handle))
        require(
            item
            and item["name"] == v.name
            and item["reader"] == v.a.token
            and item["retention"] == v.retention
            and item["expires"] > v.now
            and item["incarnation"] == v.incarnation
            and item["policy"] == v.a.meta["epoch"],
            "STALE_VIEW",
        )
        v.a.expires = min(v.a.expires, item["expires"])
        return item

    def read(self, v, op, p):
        args = dict(p)
        cur = args.pop("cursor", None)
        limit = integer(args.get("limit", 8), 1, 50)
        signature = digest(canonical([op, args]))
        result = {
            "view": opaque(),
            "asOf": v.now,
            "truncated": False,
            "warnings": [],
            "coverage": {"population": "admitted events only", "roster": "unknown"},
        }
        if cur:
            frozen = self.saved(v, cur)
            require(frozen.get("signature") == signature, "STALE_VIEW")
            result = dict(frozen["result"])
        else:
            streams = stream_rows(v, {})
            result["coverage"]["state"] = (
                "unknown"
                if not streams
                else (
                    "partial"
                    if any(s["coverage"] != "closed" for s in streams)
                    else "closed for admitted streams"
                )
            )
        if op == "turns":
            fields(args, "session", "from to verbatim limit")
            # A turn cursor keeps a position and a receipt cut. Materializing
            # future pages here would charge their events and bytes up front.
            rows, following = turn_page(v, args, limit, frozen["turn"] if cur else None)
            if following:
                result["next"] = self.save(v, signature=signature, turn=following, result=dict(result))
            result["items"] = rows
            return result
        if cur:
            rows = frozen["rows"]
        else:
            if op == "read":
                rows = [exact(v, args)]
            elif op in {"sessions", "coverage"}:
                fields(args, "", "session actor task run after before limit")
                rows = stream_rows(v, args)
                if op == "coverage":
                    rows = coverage(v, rows)
                    if v.sql("SELECT count(*) FROM #events").fetchone()[0] <= 2000:
                        missing = sum(
                            r["grounding_status"] == "unreported" for r in action_tables(timeline(v))["actions"]
                        )
                        result["coverage"]["unreportedActions"] = missing
            elif op in {"search", "select", "investigate"}:
                fields(args, "terms", "actor task run session scope after before kinds limit selection")
                if "selection" in args:
                    selection = self.saved(v, args["selection"])
                    require("refs" in selection, "STALE_VIEW")
                    args["selected"] = selection["refs"]
                rows = search(v, args, 2001)
                if op == "select":
                    require(len(rows) <= 2000, "LIMIT")
                    result["selection"] = self.save(v, refs=[r["ref"] for r in rows])
                if op == "investigate":
                    # Bounded programmatic reduction. A report is never an independent observation.
                    candidates = rows[:16]
                    result["coverage"]["exhausted"] = len(rows) > len(candidates)
                    result["openQuestions"] = ["No independent proof of population completeness."]
                    rows = [
                        exact(v, {"ref": r["ref"], "lo": r["range"][0], "hi": r["range"][1]})
                        for r in candidates
                    ]
            elif op == "neighbors":
                rows = neighbors(v, args)
            elif op == "sources":
                rows = source_links(v, args)
            elif op == "actions":
                fields(args, "", "limit")
                rows = action_tables(timeline(v))["actions"]
            elif op == "describe":
                fields(args)
                rows = [{"table": k, "columns": names.split()} for k, names in TABLES.items()]
                limit = 50
            elif op == "query":
                require(isinstance(args.get("sql"), str))
                require(valid_bindings(args.get("bindings", [])), "QUERY_REJECTED")
                if "selection" in args:
                    valid = self.saved(v, args["selection"])
                    require("refs" in valid, "STALE_VIEW")
                    args["selection"] = valid["refs"]
                has_claims = "claims" in args["sql"].lower()
                rows = sql_query(v, args, graph(v) if has_claims and "derive" in v.a.enabled else [])
                limit = 50
            elif op == "graph":
                fields(args, "", "limit")
                rows = graph(v)
            elif op == "moduleRank":
                rows = module_rank(v, args)
            elif op in {"state", "suggest"}:
                live = "registry" in v.a.attached and Registry(v.a).live()
                if op == "state":
                    fields(args, "", "section")
                    result.update(packet(v, args, live))
                else:
                    result.update(suggest(v, args, live))
                return result
            else:
                raise Fault("UNSUPPORTED")
            if len(rows) > 2000 or (op == "neighbors" and len(rows) > 64):
                result["truncated"] = True
                result["warnings"].append("Narrow the window. No absence inference.")
                rows = rows[: 64 if op == "neighbors" else 2000]
        if len(rows) > limit:
            require(len(canonical(rows).encode()) <= 4 << 20, "LIMIT")
            result["next"] = self.save(v, signature=signature, rows=rows[limit:], result=dict(result))
        result["items"] = rows[:limit]
        return result

    def journal(self, v, op, p):
        v.a.writer("importer")
        policy = v.a.policy
        require(policy.get("workspace") and v.a.grant.get("hubAgent"), "UNAUTHENTICATED")
        source = v.a.key("journal", policy["workspace"], policy["sourceEpoch"])
        row = v.sql("SELECT * FROM #importer WHERE source=?", source).fetchone()
        v.mark()
        if op == "openImporter":
            fields(p)
            fence = (row["fence"] if row else 0) + 1
            cut = row["cut"] if row else policy["startAfter"]
            v.sql(
                """INSERT INTO #importer VALUES(?,?,NULL,?,?) ON CONFLICT(source) DO UPDATE SET
                     fence=excluded.fence,owner=excluded.owner""",
                source,
                cut,
                fence,
                v.a.token,
            )
            return {
                "after": cut,
                "fence": fence,
                "workspace": policy["workspace"],
                "agentId": v.a.grant["hubAgent"],
                "sourceEpoch": policy["sourceEpoch"],
            }
        fields(p, "fence sourceEpoch after events", "head")
        require(
            row
            and row["fence"] == p["fence"]
            and row["owner"] == v.a.token
            and policy["sourceEpoch"] == p["sourceEpoch"],
            "FENCED",
        )
        after, cut = integer(p["after"]), row["cut"]
        require(after <= cut, "RESYNC")
        head = integer(p["head"]) if "head" in p else row["head"]
        require(head is None or head >= max(cut, row["head"] or 0), "RESYNC")
        for e in bounded(p["events"], 100):
            fields(e, "sequence type eventId")
            seq = integer(e["sequence"])
            require(seq == after + 1 and (head is None or seq <= head), "RESYNC")
            key = v.a.key(source, seq)
            payload = {"kind": "journal", "sourceKey": ident(e["eventId"]), "eventType": ident(e["type"])}
            v.append(payload, key, "importer", imported=key)
            cut, after = max(cut, seq), seq
        v.sql("UPDATE #importer SET cut=?,head=? WHERE source=?", cut, head, source)
        return {"after": cut, "coverage": "closed" if head is not None and head == cut else "open"}

    def exposure(self, v, op, p, nonce):
        if op == "assemble":
            fields(p, "gate")
            require(p["gate"] == "clear" and "registry" in v.a.attached and Registry(v.a).live(), "INCOMPLETE")
            info = host_packet(v, True)
            # A byte bound is conservative for byte-fallback tokenizers.
            require(len(canonical(info).encode()) <= 512, "LIMIT")
            return {"offered": info, "inclusion": "unknown"}
        fields(p, "packet stage epoch")
        require(p["stage"] in {"built", "offered", "approved", "included", "submitted", "unknown"})
        expected = host_packet(v, "registry" in v.a.attached and Registry(v.a).live())
        require(p["packet"] == expected["packet"] and integer(p["epoch"]) == expected["epoch"], "STALE_VIEW")
        prev = v.sql("SELECT * FROM #exposure WHERE request=?", nonce).fetchone()
        fingerprint = digest(canonical(p))
        if prev:
            require(prev["fingerprint"] == fingerprint, "KEY_REUSED")
        else:
            v.sql(
                "INSERT INTO #exposure VALUES(?,?,?,?,?,?)",
                nonce,
                fingerprint,
                p["packet"],
                p["stage"],
                p["epoch"],
                min(v.a.expires, v.now + 86_400_000),
            )
            v.mark()
        return {"recorded": p["stage"], "understood": "unknown"}
