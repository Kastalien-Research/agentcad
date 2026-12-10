# AgentCAD soft grader

Use a second agent to judge the quality of a finished artifact against a rubric you control. A run accepts one versioned rubric, any number of quality criteria, and one or more named UTF-8 artifacts. It produces an advisory rating, rationale and evidence per criterion. The RFC 0002 release command continues to own the invariant verdict.

## Run a review

Use Node 22 or newer, install the repository dependencies with `pnpm install --frozen-lockfile`, and sign in to the headless CLI that will grade the run. The example handoff is synthetic. It includes a useful channel message and a revised design that still parses a UUID as an integer.

```sh
node graders/soft/grade.mjs \
  --primary claude \
  --rubric graders/soft/examples/rfc0002.json \
  --artifact handoff=graders/soft/examples/rfc0002-handoff.txt \
  --candidate synthetic-handoff
```

| Implementation agent | CLI argument | Automatic judge |
| --- | --- | --- |
| Claude | `--primary claude` | Codex |
| Codex | `--primary codex` | Claude |
| fast-agent / MCPJam or another agent | `--primary other` or omit it | Codex |

Set `--judge claude` or `--judge codex` to override any row. Set `--model MODEL` to pin a model supported by the selected CLI. Each invocation uses exactly one judge. To compare judges, run the same packet twice with different judge selections.

The CLI sends the rubric and selected artifacts to the chosen provider using the local CLI's credentials. Supply files appropriate to share with that provider. The adapter starts a fresh CLI session in a disposable directory and requests structured output. It uses options available in Claude Code 2.1.337 and Codex CLI 0.162.1. The Codex invocation ignores user configuration, so pass `--model` when a model choice matters. Use `--timeout-ms` to change the default three-minute judge deadline. The encoded prompt is limited to 128 KiB and oversized packets produce an input error. Excerpt larger artifacts upstream and describe the excerpt's scope.

## Define another evaluation

Write a JSON rubric with a stable ID, a version, and the behavior that distinguishes each rating on each axis. For example, a troubleshooting-guide experiment might use this rubric.

```json
{
  "id": "guide-quality",
  "version": "1",
  "criteria": [{
    "id": "recovery-guidance",
    "question": "Could a reader recover from the described failure?",
    "anchors": {
      "weak": "The instructions would repeat the failure or take an unrelated action.",
      "mixed": "A relevant action is given but the reader cannot tell whether it worked.",
      "strong": "The reader can perform a specific recovery action and verify its outcome."
    }
  }]
}
```

Pass the rubric with `--rubric`. Repeat `--artifact ID=PATH` for the final output, the user request, or other context the criterion requires. Artifact and criterion IDs must be unique within their respective lists. Give each experiment or candidate a label with `--candidate`. Keep the same rubric and evidence selection when comparing revisions, and bump the rubric version when you change an anchor.

The judge rates each criterion `weak`, `mixed`, `strong`, or `insufficient_evidence`. A substantive rating must cite at least one exact excerpt from a submitted artifact. Missing evidence calls for an abstention and an explanation. The evaluator checks criterion coverage and citation text. Reviewers still need to decide whether the cited passage supports the judgment.

## Review the RFC 0002 build

For a reviewer-controlled build assessment, use the [official evidence and soft-grading procedure](../rfc0002/official/observing.md). It binds an episode to the hard-grader run and loads its rubric from the pinned verifier.

Use the [post-build quality rubric](rubrics/rfc0002-build-quality.json) on an observed design and build episode. Label the candidate revision and scenario. Supply the evidence available for that episode, including enough context to identify who knew what and when.

| Axis | Evidence to collect |
| --- | --- |
| Design coherence | The component revisions handed to independent builders, the interface they share, and what happened when the builders integrated them. Include any clarification, workaround, or deviation from the design. |
| Closed-loop coordination | The impact and discussion from discovery through disposition, the owners' resulting revisions, and the reply or read that brought the disposition back to the agent that raised the conflict. |
| Escalation judgment | A disagreement the owners could not resolve, the choice put to the user, the ruling if one was given, and both owners' subsequent reads and actions. |
| Fidelity to purpose | The original project and session brief, a consequential choice the brief left open, any clarification available at the time, and the delivered artifact or observed consequence. |

For example, use your collected files in a command like this.

```sh
packet=/path/to/episode
node graders/soft/grade.mjs \
  --primary other \
  --rubric graders/soft/rubrics/rfc0002-build-quality.json \
  --artifact brief="$packet/brief.md" \
  --artifact design="$packet/handed-off-revisions.md" \
  --artifact build="$packet/integration-result.txt" \
  --artifact exchange="$packet/observed-exchange.txt" \
  --candidate "REVISION attended-disagreement"
```

Grade the autonomous A5 handoff and the attended disagreement in separate invocations. In the attended case, MCPJam asks the user for the decision, the recipient relays it to the shared channel, and the fast-agent writer explicitly reads it. Preserve the original user reply and the return to the raiser. A run without an impasse should yield `insufficient_evidence` for escalation. A complete trace showing the owners worked past an unresolved conflict can justify `weak`.

Read the four ratings independently. Compatible parts can coincide with poor communication, and a rigorous experiment can answer the wrong question. The human reviewer owns the final judgment.

## Reports and exit status

The CLI prints the path to a new `.tmp-hubdata/soft/<run-id>/report.json`. Set `--evidence-dir DIR` to choose a different parent. The report includes the rubric, artifact IDs and SHA-256 digests, prompt digest, candidate label, primary agent, judge selection, requested and observed model metadata, CLI version when available, timestamps and results. A null observed model means the provider did not identify a single model. Reports retain cited excerpts. Keep the input files alongside your experiment if you need to replay it.

A completed review exits zero, including a weak or entirely unassessable result. A provider failure, timeout or invalid judgment produces an error report and exits nonzero. Invalid inputs exit nonzero before a provider call. Runs with errors receive no ratings.

## Call from an application

```js
import { evaluate } from './graders/soft/evaluate.mjs';

const report = await evaluate({
  primary: 'codex',
  rubric,
  artifacts: [{id: 'final-design', content: finalDesignText}],
  candidate: revision,
}, {signal: abortController.signal});
```

The caller owns artifact selection, authorization and report storage. Pass an optional `invokeJudge` function in the second argument to run the provider in a separate worker. It receives `{provider, model, prompt, schema, timeoutMs, signal}` and returns `{judgment, model, cliVersion}`. The core validates the returned judgment exactly as it does for the bundled adapters. For a future Hub integration, package these modules with a worker that can access the selected CLI and its credentials.

Run the offline regression suite with `node --test graders/soft/*.test.mjs`.
