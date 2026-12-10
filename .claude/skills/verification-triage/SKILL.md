---
name: verification-triage
description: Choose the next experiment or repair after a failed, blocked, or repeatedly inconclusive acceptance run. Use when the result leaves room for competing explanations or a previous repair did not change the verdict.
---

# Verification triage

Use this when someone asks, “It still fails. What should we do next?” Leave enough evidence for another engineer or agent to pick up at the decision you reached. The person running the investigation owns the notes.

## Read the run before choosing the work

1. Quote the requirement being judged and the verdict the authorized verifier issued. Identify the candidate, verifier, client and relevant runtime or fixture for this run. Link the original report and trace. If a pin is missing or differs from the comparison run, say which comparison that limits.
2. Follow one affected claim through the trace. Who made the call? What was the last successful step, the first unexpected observation, and the assertion that actually ran? Mark downstream assertions the run never reached. Group gates that stopped at the same prerequisite. A genuine failure at one boundary can leave a later claim open.
3. Trace the proposed change through that exact path. If the symptom is reproduced, its owner is identifiable, and a narrow check would distinguish a repair from the previous behavior, hand off the repair with that evidence. Otherwise name the live explanations that would send work to different owners or change the next action.

## Choose a probe that changes a decision

Write down what each explanation predicts **before** running the probe. Choose the cheapest observation on which the predictions differ. Hold the other relevant inputs fixed and name the one change under test. Record the command or procedure, owner, observable result and stopping condition. Use the contract's deadline when specified. Label any investigator-selected time limit as a diagnostic budget.

When the measurement path is in question, send a known-good case through the actual client, route, and recorder used by the gate. If a proposed verifier change could admit the wrong actor, data, or behavior, also run a deliberately invalid example that should still be rejected. A repair to the verifier belongs to its owner. Keep the original verdict and evidence alongside any experimental result.

After the probe, record which prediction the observation supports, what remains open, and who takes the next action. If the same attempt would yield the same information, stop and identify the missing observation or access. A repeated run makes sense when it tests a stated possibility, such as intermittent failure, with a defined budget. The designated release verifier owns the release verdict.

## Leave a record someone can resume

Append one plan per attempted probe and its result to the existing issue, work log, or run notes. Keep the original reports where the runner wrote them. Take the time of the first ambiguous result from the original run when available. A few lines and links usually suffice.

```text
PLAN  <time>  <gate or claim>  <process revision>  <run ID and evidence link>
      Candidate / verifier / client or fixture pins. Official verdict. First observed boundary.
      Explanations → differing predictions. Probe + owner + budget. Decision for each outcome.
RESULT <time> <plan reference> <observation and artifact link>
      Decision + owner. Open question or condition for resuming.
```

Use the skill's Git revision as the process revision. If the probe is pending, leave the PLAN open. If it yields no new evidence, record that outcome. When resuming, read the last entry and its artifacts before spending another attempt. When the result changes a consequential project decision, link the decision to this evidence.

## Tune the process

Review comparable investigations at a natural checkpoint. Count attempts that produced no new evidence, and measure time from the first ambiguous result to a decision with supporting evidence. Include still-open investigations and report their age separately. Check how often later evidence reversed the assigned cause or owner. This catches procedures that appear faster because they encourage premature guesses.

When a pattern recurs, change one process rule in Git, write down the improvement it predicts, and try it on a comparable case. Keep the revision only if the evidence warrants it. For an example of a planned probe with the outcome still open, see [the RFC 0002 investigation](references/rfc0002.md).
