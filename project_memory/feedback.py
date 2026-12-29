"""Rebuildable evidence, experimental steering and module discovery.

No operation in this module calls a tool, grants access, or promotes a claim.
"""

import contextlib
import math
import sqlite3
from collections import defaultdict

from .validation import bounded, canonical, fields, ident, integer, require
from .views import action_tables, exact, search, terms_query, timeline


def graph(v):
    v.a.feature("derive")
    rows = timeline(v)
    edges = defaultdict(list)
    for edge in v.sql("SELECT * FROM #edges ORDER BY source,relation,target"):
        edges[edge["source"]].append((edge["relation"], edge["target"]))
    veto = dict(v.sql("SELECT ref,reason FROM #veto"))
    status, roots, facts, out = {}, {}, {}, []
    complete_scope = all(v.a.grant.get(k) for k in ("task", "run", "snapshot", "environment", "toolVersion"))
    for row in rows:  # edges refer only to an earlier, admitted record
        ref, data = row["ref"], row["data"]
        kind, f = row["kind"], data.get("fact")
        basis = [r for rel, r in edges[ref] if rel in {"based_on", "derived_from", "observed_from"}]
        current = complete_scope and row["scope"] == v.scope and not data.get("historical")
        stale = not current or any(status.get(r) not in {"eligible", "working", "verified"} for r in basis)
        stale |= row["fidelity"] in {"quota", "oversize", "withheld", "truncated"} or kind == "gap"
        root = data.get("root")
        roots[ref] = set()
        if root and f and kind == "measurement" and not stale:
            roots[ref].add(root)
        if f:
            facts[ref] = f
        status[ref] = veto.get(ref, "stale" if stale else "eligible")
        if kind != "claim" or not f:
            continue
        for premise in basis:
            if facts.get(premise) == f and status.get(premise) in {"eligible", "working", "verified"}:
                roots[ref].update(roots[premise])
        if status[ref] == "eligible":
            status[ref] = "verified" if len(roots[ref]) >= 2 else "working"
        out.append(
            {
                "ref": ref,
                "subject": f["subject"],
                "predicate": f["predicate"],
                "object": f["value"],
                "status": status[ref],
                "scope_ref": row["scope"],
                "expires": row["expires"],
                "check": data["check"],
                "terms": data["terms"],
                "roots": len(roots[ref]),
                "basis": basis,
                "spans": data.get("spans", {}),
                "current": current,
            }
        )
    return out


def packet(v, p, live):
    mode = p.get("section", "claims")
    require(mode in {"claims", "entities", "constraints", "unresolved", "changes"})
    current = [c for c in graph(v) if c["current"]]
    if mode == "constraints":
        current = [c for c in current if c["status"] == "verified"]
    elif mode == "unresolved":
        current = [c for c in current if c["status"] != "verified"]
    elif mode == "changes":
        current = [c for c in current if c["status"] in {"questioned", "refuted", "superseded", "stale"}]
    current.sort(key=lambda c: c["status"] in {"working", "verified"})
    stream = v.stream("agent")
    data = {
        "task": v.lens("task", v.a.grant.get("task")),
        "epoch": stream["epoch"] if stream else 0,
        "scope": v.scope,
        "section": mode,
        "version": "uc.state/1",
        "authority": "untrusted",
        "live": live,
        "items": [],
        "omitted": False,
    }
    for claim in current:
        item = {k: val for k, val in claim.items() if k not in {"terms", "current", "scope_ref", "spans"}}
        if mode == "entities":
            item = {"entity": claim["subject"], "basis": claim["ref"], "status": claim["status"]}
        if len(data["items"]) >= 4 or len(canonical(data).encode()) + len(canonical(item).encode()) > 3800:
            data["omitted"] = True
            continue
        data["items"].append(item)
    cut = v.sql("SELECT coalesce(max(id),0) FROM #events").fetchone()[0]
    data["packet"] = v.a.key(v.name, v.retention, v.a.meta["epoch"], cut, data)
    return data


def tool_cards(tools, words):
    if not tools:
        return []
    with contextlib.closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE VIRTUAL TABLE candidates USING fts5(name,description,tags)")
        db.executemany(
            "INSERT INTO candidates VALUES(?,?,?)",
            [(t["name"], t["description"], " ".join(t["tags"])) for t in tools],
        )
        order = db.execute(
            "SELECT rowid FROM candidates WHERE candidates MATCH ? "
            "ORDER BY bm25(candidates,4,1,2),name LIMIT 64",
            (terms_query(words),),
        )
        return [tools[r[0] - 1] for r in order]


def host_packet(v, live):
    """Prepare a separately bounded offer. No host callback is inferred here."""
    source = packet(v, {}, live)
    offered = {key: source[key] for key in ("task", "epoch", "version", "authority", "live", "omitted")}
    offered.update({"items": [], "packet": source["packet"]})
    # 512 UTF-8 bytes gives a conservative token bound on byte-fallback hosts.
    # Keep the exact claim ref and the complete next check or omit the claim.
    for item in source["items"]:
        claim = {k: item[k] for k in ("ref", "subject", "predicate", "object", "status", "check")}
        if len(canonical({**offered, "items": [*offered["items"], claim]}).encode()) <= 512:
            offered["items"].append(claim)
        else:
            offered["omitted"] = True
    offered["packet"] = v.a.key("host", offered)
    return offered


def lane(raw, hints, key, treatment, forced=None):
    def order(items):
        unique = {}
        for item in items:
            unique.setdefault(item[key], item)
        return list(unique.values())

    base = order(([forced] if forced else []) + raw)[:8]
    if not hints or treatment == "raw":
        return base
    if treatment == "single":
        prior = {item[key]: i for i, item in enumerate(raw, 1)}
        eligible = [(r, item) for r, item in enumerate(hints, 1) if item[key] not in {b[key] for b in base}]

        def score(entry):
            rank, item = entry
            original = prior.get(item[key], math.inf)
            return (-(1 / (4 + original) + 0.25 / (4 + rank)), original, item[key])

        if not eligible:
            return base
        _, chosen = min(eligible, key=score)
        return order(base[: 6 + int(forced is not None)] + [chosen] + base)[:8]
    return order(([forced] if forced else []) + hints + raw)[:8]


def suggest(v, p, live):
    fields(p, "", "ref terms tool catalog treatment choice policy scope kinds binding")
    if "ref" in p:
        return {"path": "explicit_ref", "items": [exact(v, {"ref": p["ref"]})]}
    if "binding" in p:
        # Keyed lookup must use the live binding, independently supplied by the broker.
        require(live and p["binding"] == v.a.grant.get("run"), "UNAVAILABLE")
        rows = search(v, {"terms": p["terms"], "scope": v.scope}, cap=8)
        return {"path": "binding_lookup" if rows else "unresolved", "items": rows}
    treatment = p.get("treatment", "raw")
    require(
        treatment in {"raw", "single", "full"} and p.get("policy", "provisional") in {"provisional", "verified"}
    )
    terms = p.get("terms")
    terms_query(terms)
    filters = {k: p[k] for k in ("scope", "kinds") if k in p}
    raw = search(v, {"terms": terms, **filters}, cap=64)
    allowed = (
        v.a.policy.get("tools", [])
        if ("tools" in v.a.enabled and p.get("catalog") == v.a.policy.get("catalog") and live)
        else []
    )
    raw_tools = tool_cards(allowed, terms)
    if "tool" in p:
        chosen = [t for t in allowed if t["name"] == p["tool"]]
        require(chosen, "UNAVAILABLE")
        raw_tools = chosen
    claims = [c for c in graph(v) if c["current"]] if "derive" in v.a.enabled and live else []
    eligible = [
        c
        for c in claims
        if c["status"] in {"working", "verified"}
        and c["terms"]
        and (p.get("policy") != "verified" or c["status"] == "verified")
    ]
    alternatives = sorted({canonical(c["terms"]) for c in eligible})
    if p.get("choice"):
        eligible = [c for c in eligible if c["ref"] == p["choice"]]
    elif len(alternatives) > 1:
        eligible = []
    if filters.get("scope", v.scope) != v.scope:
        eligible = []
    lead = eligible[-1] if eligible else None
    hint = lead["terms"] if lead and treatment != "raw" else []
    evidence = (
        search(v, {"terms": hint, **filters, "scope": v.scope}, cap=64)
        if hint and "evidence" in v.a.enabled
        else []
    )
    # Self-repetition is not a retrieved supporting example.
    evidence = [r for r in evidence if r["kind"] not in {"claim", "challenge", "ground", "correction"}]
    tools = tool_cards(allowed, hint) if hint and "tool" not in p else []
    contrary = (
        next((r for r in reversed(timeline(v)) if r["scope"] == v.scope and r["kind"] == "challenge"), None)
        if claims
        else None
    )
    card = (
        {"ref": contrary["ref"], "kind": "challenge", "reason": contrary["data"].get("reason")}
        if contrary and not filters
        else None
    )
    baseline = lane(raw, [], "ref", "raw", card)
    selected = lane(raw, evidence, "ref", treatment, card)
    selected_tools = lane(raw_tools, tools, "name", treatment)
    changed = selected != baseline or selected_tools != raw_tools[:8]
    return {
        "path": "conditioned_search" if changed else "raw_search",
        "items": selected,
        "tools": selected_tools,
        "raw": baseline,
        "rawTools": raw_tools[:8],
        "displaced": [r["ref"] for r in baseline if r not in selected],
        "displacedTools": [t["name"] for t in raw_tools[:8] if t not in selected_tools],
        "lead": lead["ref"] if changed else None,
        "alternatives": [c["ref"] for c in claims if c["status"] == "working"],
        "counterevidence": [c["ref"] for c in claims if c["status"] in {"questioned", "refuted"}],
    }


def module_rank(v, p):
    """Exploratory only. Caller supplies a frozen permitted census and dictionary."""
    v.a.feature("moduleRank")
    fields(p, "topics sizes tags snapshot", "b")
    require(p["snapshot"] == v.a.grant.get("snapshot") and p["snapshot"], "INCOMPLETE")
    topics = sorted({ident(topic) for topic in bounded(p["topics"], 12, 1)})
    b = integer(p.get("b", 75), 0, 100) / 100
    sizes, tags = p["sizes"], p["tags"]
    require(isinstance(sizes, dict) and 0 < len(sizes) <= 256 and isinstance(tags, dict))
    for module, size in sizes.items():
        ident(module)
        integer(size, 1)
    tables = action_tables(timeline(v))
    require(not any(r["grounding_status"] == "unreported" for r in tables["actions"]), "INCOMPLETE")
    require(not v.sql("SELECT 1 FROM #streams WHERE limited=1 LIMIT 1").fetchone(), "INCOMPLETE")
    families = defaultdict(lambda: defaultdict(set))
    basis = defaultdict(list)
    for row in tables["action_sources"]:
        if row["result"] not in {"success", "failure"}:
            continue
        module, key = row["module_ref"], row["resource_ref"]
        edition = row["revision_ref"]
        require(module in sizes and edition, "INCOMPLETE")
        labels = tags.get(key, {}).get(edition)
        require(labels is not None, "INCOMPLETE")
        families[module][key].update(ident(t) for t in bounded(labels))
        basis[module].append(row["declaration_ref"])
    n = len(sizes)
    avg = sum(sizes.values()) / n
    scores = {
        mod: {
            "module": mod,
            "lines": size,
            "score": 0.0,
            "D": len(families[mod]),
            "topics": {},
            "citations": sorted(set(basis[mod])),
        }
        for mod, size in sizes.items()
    }
    for topic in topics:
        freq = {m: sum(topic in tags for tags in families[m].values()) for m in sizes}
        df = sum(f > 0 for f in freq.values())
        idf = math.log(1 + (n - df + 0.5) / (df + 0.5))
        for module, f in freq.items():
            item = scores[module]
            item["topics"][topic] = {"f": f, "df": df, "share": f / item["D"] if item["D"] else None}
            item["score"] += idf * 2.2 * f / (f + 1.2 * (1 - b + b * sizes[module] / avg))
    return sorted(scores.values(), key=lambda item: (-item["score"], item["module"]))
