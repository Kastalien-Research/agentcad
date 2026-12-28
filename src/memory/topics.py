"""Optional, frozen module-discovery comparison. Exact links never depend on it."""

import math
from actions import project_actions, resource, safe_text
from common import array, decode, encode, fields, ident, integer, operation, require, uid
from reader import events, page, window


def bm25(lengths, evidence, topics, adjustment=0.75, saturation=1.2):
    n = len(lengths)
    require(n > 0 and all(length > 0 for length in lengths.values()), "INCOMPLETE")
    mean = sum(lengths.values()) / n
    df = {t: sum(bool(evidence.get(m, {}).get(t)) for m in lengths) for t in topics}
    result = []
    for module, length in lengths.items():
        score = 0
        counts = {}
        for topic in set(topics):
            f = len(evidence.get(module, {}).get(topic, set()))
            counts[topic] = f
            weight = math.log(1 + (n - df[topic] + 0.5) / (df[topic] + 0.5))
            score += (
                weight
                * (saturation + 1)
                * f
                / (f + saturation * (1 - adjustment + adjustment * length / mean))
            )
        result.append({"module": module, "lines": length, "counts": counts, "score": score})
    return sorted(result, key=lambda r: (-r["score"], r["module"]))


@operation("dictionary", "owner", "version lengths editions snapshot", feature="topics", archive=True)
def dictionary(b, p):
    sizes = p["lengths"]
    require(isinstance(sizes, dict) and 0 < len(sizes) <= 256)
    for name, size in sizes.items():
        ident(name)
        integer(size, 1)

    def edition(item):
        fields(item, "resource revision family tags")
        resource(item["resource"])
        ident(item["revision"])
        resource(item["family"])
        array(item["tags"], safe_text)
        return item

    editions = array(p["editions"], edition, 1000)
    require(len({(row["resource"], row["revision"]) for row in editions}) == len(editions))
    require(b.scope.get("tree") == ident(p["snapshot"]), "INCOMPLETE")
    did = uid()
    b.sql(
        "INSERT INTO dictionaries VALUES(?,?,?,?,?)",
        did,
        b.vault["id"],
        ident(p["version"]),
        encode(p),
        b.vault["checkpoint"],
    )
    return {"dictionary": did}


@operation(
    "topics",
    "read",
    "dictionary topics",
    "limit cursor source",
    feature="topics",
    archive=True,
    mutation=False,
)
def topics(b, p):
    require("read" in b.features, "UNSUPPORTED")
    row = b.one(
        "SELECT body,cut FROM dictionaries WHERE vault=? AND id=?", b.vault["id"], ident(p["dictionary"])
    )
    require(row["cut"] == b.vault["checkpoint"], "STALE_VIEW")
    data = decode(row["body"])
    require(data["snapshot"] == b.scope.get("tree"), "INCOMPLETE")
    lengths = data["lengths"]
    dictionary = {(entry["resource"], entry["revision"]): entry for entry in data["editions"]}
    query = set(array(p["topics"], safe_text, 8))
    require(query)
    win = window(b, p)
    rows = [item for item in events(b, {}, win) if decode(item["scope"]).get("tree") == data["snapshot"]]
    actions, citations, curated = project_actions(b, rows)
    require(not any(e["kind"] in {"gap", "aborted"} for e in rows), "INCOMPLETE")
    basis = p.get("source", "cited")
    require(basis in {"curated", "cited"})
    if basis == "cited":
        require(
            not any(
                action["proposal_ref"] and action["grounding_status"] in {"unreported", "unknown"}
                for action in actions
            ),
            "INCOMPLETE",
        )
        executed = {
            e["action"] for e in rows if e["kind"] in {"test_result", "effect"} and e["role"] == "executor"
        }
        links = [item for item in citations if item["action_ref"] in executed]
    else:
        links = curated
    counts, matched, all_resources = {}, {}, {}
    for item in links:
        module = item["module_ref"]
        entry = dictionary.get((item["resource_ref"], item["revision_ref"]))
        require(module in lengths and entry is not None, "INCOMPLETE")
        family = entry["family"]
        all_resources.setdefault(module, set()).add(family)
        for topic in set(entry["tags"]) & query:
            counts.setdefault(module, {}).setdefault(topic, set()).add(family)
            matched.setdefault(module, set()).add(item["row_ref"])
    scores = bm25(lengths, counts, query)
    for item in scores:
        module = item["module"]
        total = len(all_resources.get(module, set()))
        item["families"] = total
        item["per1000"] = 1000 * total / item["lines"]
        item["share"] = {t: f / total if total else None for t, f in item["counts"].items()}
        item["citations"] = sorted(matched.get(module, set()))
    return page(b, p, scores, win, coverage="frozen supplied sizes and admitted actions only", source=basis)
