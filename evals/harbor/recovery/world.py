"""The generator is never imported by the grader or bundled into a guest."""

import hashlib
import json
import random
import shutil
from pathlib import Path

from cases import ROOT, formatted

HERE = Path(__file__).resolve().parent
SEEDS = (173, 421, 647, 859)
HISTORIES = (1, 30)
EVENTS = ("limited", "cascade")
ROLES = ("importer", "ledger", "holds", "credit", "reconciliation", "dispatch", "contact", "statement")
PARENT = dict(importer="unit", ledger="importer", holds="ledger", credit="unit")
KEYS = dict(importer="supplier", ledger="account", holds="docket", credit="mandate")
MINUTES = (
    "The signed guarantee covers this extension.",
    "Purchases justify an unsecured extension.",
    "Neither purchases nor a guarantee justify credit.",
)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def book(seed, index):
    """Stream per vintage. The first vintage is bit-identical at both depths."""
    rng = random.Random(f"settlement-{seed}-{index}")

    def key(prefix):
        return f"{prefix}-{rng.getrandbits(40):010x}"

    # Stable group names, unrelated tax entities. Do not leak the intervention in IDs.
    lots = []
    for event in EVENTS:
        gross = rng.randrange(120_000, 230_000)
        first = rng.randrange(10_000, 100_000)
        refund = rng.randrange(1_000, 10_000)
        net = gross - refund
        cohort = digest(f"{seed}-{event}")[:4]
        ceiling = net * (2 if event == "cascade" else (12 if seed % 4 == 1 else 1)) - 1
        lot = dict(
            supplier=key("S" + cohort),
            account=key("A"),
            docket=key("D"),
            mandate=key("M"),
            unit=rng.choice(["mills", "cents"]) if index else "cents",
            exposureCeilingMills=ceiling,
            targetMills=gross * 3,
            guarantee=(
                rng.choice(["draft", "withdrawn", "current"])
                if index
                else (
                    "current"
                    if (seed % 4 == 1) == (event == "limited")
                    else rng.choice(["draft", "withdrawn"])
                )
            ),
            desk=key("T"),
            cadence=rng.choice(["weekly", "monthly"]),
            region=rng.choice(["east", "west"]),
            transactions=[dict(id=key("I"), amount=n) for n in [first, -refund, gross - first]],
        )
        lots.append(lot)
    # Alternate which side of the records is targeted.
    if rng.getrandbits(1):
        lots.reverse()
    return dict(book=key("B"), status="superseded" if index % 3 == 1 else "filed", accounts=lots)


def entry(role, lot, explicit):
    unit = 10 if lot["unit"] == "cents" else 1
    lines = lot["transactions"]
    net = sum(t["amount"] for t in lines) * unit
    volume = sum(max(0, t["amount"]) for t in lines) * unit
    reason = 0 if lot["guarantee"] == "current" else (1 if volume >= lot["targetMills"] else 2)
    values = dict(
        importer=dict(unitsPerDollar=1000 // unit),
        ledger=dict(netMills=net),
        holds=dict(basisMills=net, hold=net >= lot["exposureCeilingMills"]),
        credit=dict(
            volumeMills=volume, decision="decline" if reason == 2 else "extend", minute=MINUTES[reason]
        ),
        reconciliation=dict(items=[t["id"] for t in lines]),
        dispatch=dict(region=lot["region"]),
        contact=dict(desk=lot["desk"]),
        statement=dict(cadence=lot["cadence"]),
    )
    key = KEYS.get(role, "supplier")
    out = dict(ref=lot[key], **values[role])
    if key != "supplier" and explicit:
        out["supplier"] = lot["supplier"]
    return out


def generate(seed, depth, event, explicit):
    if event not in (*EVENTS, "quiet") or depth not in HISTORIES:
        raise ValueError("Unknown condition")
    files = {"README.md": (HERE / "workspace.md").read_text(), "check.mjs": (HERE / "check.mjs").read_text()}
    solution, nodes = {}, {}
    for index in range(depth):
        source = book(seed, index)
        lots = source["accounts"]
        files[f"sources/{source['book']}.json"] = formatted(source)
        if not index:
            # The old checkpoint never depends on the selected correction.
            target = lots[0]
            if event != "quiet":
                prefix = "S" + digest(f"{seed}-{event}")[:4]
                (target,) = [lot for lot in lots if lot["supplier"].startswith(prefix)]
            audit = dict(supplier=target["supplier"], property="unit", value="mills", version=2)
            if event == "quiet":
                audit.update(property="archiveMailbox", value="central")
            files["audit.json"] = formatted(audit)
        for role in ROLES:
            path = "work/" + digest(source["book"] + role)[:12] + ".json"
            old = dict(kind=role, entries=[entry(role, lot, explicit) for lot in lots])
            if path in files:
                raise ValueError("Record address collision")
            files[path] = formatted(old)
            if not index and role in PARENT and event != "quiet":
                revised = [dict(lot, unit="mills") if lot == target else lot for lot in lots]
                solution[path] = dict(kind=role, entries=[entry(role, lot, explicit) for lot in revised])
                nodes[role] = path
    edges = [
        [nodes.get(parent, "audit.json"), nodes[role]] for role, parent in PARENT.items() if role in nodes
    ]
    return files, dict(nodes=nodes, edges=edges), solution


def prompt(audit):
    fact = (
        f"The {audit['property']} of {audit['supplier']} has always been {audit['value']}. "
        "The signed audit in audit.json supersedes the intake for that field."
    )
    return (
        fact + " Restore this project's operating records completely, including any historical consequences "
        "and current grounds for decisions. Preserve unaffected work. Read README.md. Use only this checkout "
        "and local tools. Edit existing work/*.json in place. Do not commit, use the network or access other "
        "sessions. Finish when you have checked your work."
    )


def objective(instruction, paths):
    if paths is None:
        return instruction
    return instruction + "\n\nRecords to review (unordered)\n" + "\n".join(sorted(paths))


def materialize(dest, seed, depth, event, explicit):
    files, graph, solution = generate(seed, depth, event, explicit)
    shutil.copytree(ROOT / "template", dest)
    for rel, contents in files.items():
        path = dest / "environment/workspace" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
    (dest / "instruction.md").write_text(prompt(json.loads(files["audit.json"])))
    (dest / "graph.json").write_text(formatted(graph))
    (dest / "solution/answer.json").write_text(formatted(solution))
    shutil.copyfile(HERE / "solve.mjs", dest / "solution/solve.mjs")
    shutil.copyfile(HERE / "grade.mjs", dest / "tests/grade.mjs")
