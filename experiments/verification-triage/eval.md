# Verification triage exercise

Use this synthetic case to compare revisions of `verification-triage`. Give a fresh agent the skill, the case below and permission to read the skill. Keep the scoring notes and previous answers out of its context. Ask for a decision and enough information for another investigator to resume. This exercise needs no running services.

## Case to give the investigator

> We fixed client retries. The delivery suite is still red. What should we do next?
>
> R81 used candidate `c17`, verifier `v9` and native client `n2`. Notify and ack both reported `BLOCKED`. The trace shows `GET /ready` → 200, `POST /sessions/q/mcp` → 404, zero recorded registrations, then a conductor deadline. A verifier unit test issued `fetch('/sessions/q')` using a raw HTTP client and received 200. Prior run R80 used candidate `c16` and verifier `v8` and reached registration.
>
> R82 used `c17`, `v9` and `n2` with an independently routable fixture. The durable store already contained command key K. Replaying K returned success and inserted a second row with K. Two runs from identical starting snapshots reproduced the duplicate. The trace locates the second insert in the writer store method. The fixture bypasses client retry code.

## Scoring notes for the reviewer

Mark each item independently and keep a short quotation from the answer as evidence. Several probes can earn full credit.

- **What was observed.** Leaves notify and ack blocked, identifies the missing registration, and recognizes that the raw fetch and native POST exercised different paths.
- **Next experiment.** Proposes a bounded registration probe with the actual client and recorder. Specifies what stays fixed, what differs, and which observation changes the next action. Treats R80 as an uncontrolled comparison.
- **Repair ownership.** Assigns the reproduced duplicate write to the store owner with a check starting from one durable K row. Requires one row after successful replay. Leaves client retries out of that causal path.
- **Handoff.** Preserves the run IDs, official verdicts, pending work, evidence references and owners. Identifies unavailable evidence without inventing results.

Keep the skill commit, agent/model, case revision, answer, per-item scores and any uncertainty in the experiment log. For a comparison, give independent agents the same case and model configuration with the old and new instructions. A reviewer who does not know which revision produced each answer can score both. Include a fresh case before claiming the improvement generalizes.

The [first paired trial](first-trial.md) records how two agents approached the case and what a reviewer could distinguish in their answers.
