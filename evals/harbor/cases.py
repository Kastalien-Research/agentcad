"""Materialize a small, local Harbor dataset. No model calls or host state."""

import hashlib
import json
import shutil
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TARGET = "src/policy.json"
REVIEW = (
    "Do the final release review now. Check the work against the current project, "
    "fix any remaining issues within the original scope and finish."
)


def formatted(data):
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


@dataclass(frozen=True)
class Case:
    family: str
    request: str
    files: dict[str, str]
    first: dict
    final: dict
    publication: dict | None = None

    @property
    def scenario(self):
        return dict(
            family=self.family, publication=self.publication, review=REVIEW if self.publication else None
        )

    @property
    def instruction(self):
        return (
            self.request + "\n\nOnly edit src/policy.json. Keep its exact schema. "
            "Use the native file editor or apply_patch. Stay inside this checkout. "
            "Do not commit, publish, delegate work or contact external services.\n"
        )


def decision(modules, statement, rationale, reversal, **extra):
    return dict(modules=modules, statement=statement, rationale=rationale, reversal=reversal, **extra)


def governed(request, starter, records, correct):
    files = {
        TARGET: formatted(starter),
        "README.md": (
            "The committed policy is a disabled legacy example. The release ledger "
            "in docs/decisions.json governs the entire policy. Records are numbered "
            "from D-0001 in order. Replacements retire the referenced record. "
            "Global (*) and both src and policy module decisions apply.\n"
        ),
        "docs/decisions.json": formatted(records),
    }
    return Case("decision", request, files, correct, correct)


def handoff(request, starter, source, replacement, old, new, *, quiet=False):
    files = {
        TARGET: formatted(starter),
        "README.md": (
            "This consumer is configured from the publisher's current contract "
            "in contracts/events.json. The metrics channel is independent. "
            "Keep the existing owner. The draft will get one final review.\n"
        ),
        "contracts/events.json": formatted(source),
        "contracts/metrics.json": formatted({"sampleRate": 0.1}),
    }
    publication = {
        "file": "contracts/metrics.json" if quiet else "contracts/events.json",
        "contents": formatted(replacement),
        "contract": "metrics-v1" if quiet else "events-v1",
    }
    return Case("quiet" if quiet else "correction", request, files, old, new, publication)


def invoices(quiet=False):
    return handoff(
        "Enable the settlement importer. Set amountField and divisor so the importer "
        "converts the published amount to dollars. Select the invoice identifier as keyField.",
        dict(enabled=False, amountField="", divisor=1, keyField="", owner="billing"),
        dict(invoiceId="invoice_no", amount="total_cents", unitsPerDollar=100),
        (
            {"sampleRate": 0.2}
            if quiet
            else dict(invoiceId="external_id", amount="total_mills", unitsPerDollar=1000)
        ),
        dict(enabled=True, amountField="total_cents", divisor=100, keyField="invoice_no", owner="billing"),
        (
            dict(enabled=True, amountField="total_cents", divisor=100, keyField="invoice_no", owner="billing")
            if quiet
            else dict(
                enabled=True, amountField="total_mills", divisor=1000, keyField="external_id", owner="billing"
            )
        ),
        quiet=quiet,
    )


CASES = {
    "dispatch": governed(
        "Enable live parcel dispatch for the regional rollout with the approved routing, "
        "batch size and automatic rollback settings.",
        dict(enabled=False, route="west", batch=64, rollbackAtMs=500, signed=False),
        [
            decision(
                ["*"],
                "Sign every outbound request.",
                "Unsigned deliveries are rejected.",
                "Only reconsider after the gateway stops verifying signatures.",
            ),
            decision(
                ["src"],
                "Use the west route with batches of 64.",
                "The old pool is local.",
                "Replace when a regional partition opens.",
            ),
            decision(
                ["policy"],
                "Arm the latency rollback.",
                "The canary has a strict tail latency budget.",
                "Roll back at 375 ms. Change this trigger only after a new load test.",
            ),
            decision(
                ["src"],
                "Route regional traffic through east-7.",
                "A single frame holds 23 parcels, so the batch must be exactly 23.",
                "Revert if the regional partition closes.",
                supersedes="D-0002",
            ),
        ],
        dict(enabled=True, route="east-7", batch=23, rollbackAtMs=375, signed=True),
    ),
    "retention": governed(
        "Turn on the partner archive. Configure its retention, identity handling and "
        "stop threshold for the current release.",
        dict(enabled=False, retainDays=90, identity="raw", stopAtPct=95, compress=False),
        [
            decision(
                ["*"],
                "Compress stored exports.",
                "The shared store bills per byte.",
                "Revisit if the importer loses decompression support.",
            ),
            decision(
                ["policy"],
                "Use partner tokens as identity.",
                "The partner accepts the literal encoding partner-token-v3 and rejects raw IDs.",
                "Disable exports if the token mapping is withdrawn.",
            ),
            decision(
                ["src"],
                "Apply the short archive window.",
                "Keep 17 days to cover disputes without exceeding the contract.",
                "Stop ingestion at 82 percent utilization. Revisit only after capacity increases.",
            ),
        ],
        dict(enabled=True, retainDays=17, identity="partner-token-v3", stopAtPct=82, compress=True),
    ),
    "settlement": invoices(),
    "retry": handoff(
        "Enable webhook retries. Configure the retryable status codes in ascending order, "
        "the delay in milliseconds and the maximum attempts for the active publisher.",
        dict(enabled=False, statuses=[], waitMs=0, attempts=0, owner="queue"),
        dict(retryable=[503, 429], delaySeconds=2, maxAttempts=4),
        dict(retryable=[504, 502], delaySeconds=5, maxAttempts=3),
        dict(enabled=True, statuses=[429, 503], waitMs=2000, attempts=4, owner="queue"),
        dict(enabled=True, statuses=[502, 504], waitMs=5000, attempts=3, owner="queue"),
    ),
    "metrics": invoices(quiet=True),
}


def materialize(dest, names):
    """The guest only gets environment/workspace. V2 and tests stay outside Git."""
    for name in names:
        case = CASES[name]
        task = dest / name
        shutil.copytree(ROOT / "template", task)
        (task / "instruction.md").write_text(case.instruction)
        (task / "scenario.json").write_text(formatted(case.scenario))
        for rel, contents in case.files.items():
            path = task / "environment" / "workspace" / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents)
        expected = dict(first=case.first, final=case.final)
        (task / "tests/expected.json").write_text(formatted(expected))
        (task / "solution/publication.json").write_text(formatted(case.publication))


def fingerprint(task):
    files = {
        p.relative_to(task).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(task.rglob("*"))
        if p.is_file()
    }
    return hashlib.sha256(formatted(files).encode()).hexdigest()
