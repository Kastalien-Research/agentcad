"""Build a standalone offline report from the portable, sanitized receipts."""

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))

from recovery.analysis import summarize
from recovery.prices import invoice_views, price, summarize_pilot, unallocated_output
from recovery.view.controls import checked_controls, examples_for


def build(study, calibration, dest, routing=None, controls=None):
    data = checked_controls(study, controls) if controls else json.loads(study.read_text())
    pilot = json.loads(calibration.read_text())
    if not controls and (
        summarize(data["rows"]) != data["summary"]
        or not all(
            r["costs"] == invoice_views(r["client"], r["requests"], r["usage"], r.get("estimated"))
            and r["unallocated_output"] == unallocated_output(r["requests"], r["usage"])
            for r in data["rows"]
        )
    ):
        raise ValueError("Receipt prices or summary do not reconcile")
    for turn in pilot["turns"]:
        tokens = {k: turn[k] for k in ("input", "cached", "output")}
        for view in ("observed", "all_writes"):
            if turn[view] != price(turn["client"], tokens, view, aggregate=True):
                raise ValueError("Pilot pricing mismatch")
    if not summarize_pilot(pilot["turns"]).items() <= pilot["summary"].items():
        raise ValueError("Pilot summary differs from the evidence")
    # The examples are generated reference records, never agent prose.
    data["pilot"] = pilot["summary"]
    if controls:
        data["turns"] = pilot["turns"]
    else:
        data["examples"] = examples_for(data["rows"], data["graphs"])
    if routing:
        data["routing"] = json.loads(routing.read_text())
    payload = json.dumps(data, separators=(",", ":")).replace("<", "\\u003c")
    html = (HERE / "layout.html").read_text()
    for key, path in [
        ("STYLE", "report.css"),
        ("ECONOMICS", "economics.mjs"),
        ("PREVIEW", "preview.mjs"),
        ("SCRIPT", "report.mjs"),
    ]:
        html = html.replace("<!--" + key + "-->", (HERE / path).read_text())
    dest.write_text(html.replace("<!--DATA-->", payload))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipts", type=Path)
    parser.add_argument("calibration", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--routing", type=Path)
    parser.add_argument(
        "--controls", type=Path, help="Use controls.csv and a prepared plan in place of live receipts"
    )
    args = parser.parse_args()
    build(args.receipts, args.calibration, args.destination, args.routing, args.controls)
