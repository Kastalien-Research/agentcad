"""Build a single offline evidence viewer. Run with --routing or --replication."""

import json
from pathlib import Path
import sys

import routing as r
import routing_score as study2
import replication_score as study3

HERE = Path(__file__).resolve().parent


def dataset(replication):
    if replication:
        calls = study3.load()
        _, actual = study3.replay(calls)
        cases, _ = study3.b.design()
        name = "replication-results.json"
    else:
        calls = study2.read()
        actual = study2.summarize(study2.audit(calls), calls)
        cases = r.corpus()
        name = "routing-results.json"
    assert json.loads((HERE / name).read_text()) == actual
    actions = {(v["episode"], v["provider"], v["stage"]): v["choice"] for v in calls}
    examples = []
    for episode, c in sorted(cases.items()):
        site = r.enabled(c["now"])
        right = c["labels"][c["records"][site]["target"]]
        details = {}
        for p in r.s.MODELS:
            lead = actions[episode, p, "lead"]
            details[p] = {
                "lead": lead,
                "arms": {
                    a: {
                        "choice": actions[episode, p, a],
                        "sites": [k for k, _ in r.evidence(c, a, lead)],
                    }
                    for a in r.ARMS
                },
            }
        examples.append(
            {
                "id": episode,
                "family": c["family"],
                "changed": c["changed"],
                "hit": c["hit"],
                "before": r.table(c["old"]),
                "now": r.table(c["now"]),
                "active": site,
                "correct": right,
                "samples": {k: r.s.line(rec) for k, rec in c["records"].items()},
                "operations": r.s.catalog(c, c["order"]).splitlines(),
                "responses": details,
            }
        )
    assert len(examples) == (240 if replication else 48)
    return {
        "name": "Replication" if replication else "Routing study",
        "models": r.s.MODELS,
        "cases": examples,
    }


def fragment(replication):
    payload = json.dumps(dataset(replication), separators=(",", ":"), ensure_ascii=True)
    template = (HERE / "explorer.html").read_text()
    assert template.count("%%DATA%%") == 1
    return template.replace("%%DATA%%", payload.replace("<", r"\u003c"))


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 2 or sys.argv[1] not in ("--replication", "--routing"):
        raise SystemExit(
            "Use --replication or --routing with assertions on and redirect stdout to an HTML file."
        )
    print(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    )
    print(
        '<meta http-equiv="Content-Security-Policy" content="default-src \u0027none\u0027; style-src \u0027unsafe-inline\u0027; script-src \u0027unsafe-inline\u0027">'
    )
    print(
        "<title>Inspect a model decision · Unicomplex</title><style>body{margin:0;padding:clamp(10px,4vw,60px);background:#f4f3ed}main{max-width:1040px;margin:auto}</style><body><main>"
    )
    print(fragment(sys.argv[1] == "--replication"))
    print("</main></body></html>")
