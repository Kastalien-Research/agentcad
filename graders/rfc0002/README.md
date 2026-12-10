# RFC 0002 invariant graders

For acceptance of agent-built changes, use the [reviewer-controlled verifier](official/README.md). It runs the submitted Git revision inside Docker and owns the observations and verdict.

For development, run the local grading command from the Hub checkout with the repository's pinned pnpm and installed dependencies. It returns zero only when A1 through A5 pass against the implementation revision. Running it before implementation yields a nonzero result and a report showing the outstanding evidence.

```sh
node graders/rfc0002/grade.mjs \
  --setup-probe /absolute/path/to/actual-setup-probe \
  --gap /absolute/path/to/recipient-gap.json \
  --partial /absolute/path/to/interrupted-runs.json \
  --live /absolute/path/to/playground-run.json
```

Omit unavailable inputs to see which gates are unverified. Each invocation writes a new directory under `.tmp-hubdata/rfc0002/` and prints the path to `report.json`. Use `--evidence-dir <parent>` to choose another destination. The report identifies the commit, per-check verdicts, command exit statuses and failure location. The directory retains build/test logs, the captured inputs, MCP exchanges and direct cell reads. Supply sanitized captures. Keep credentials out of setup diagnostics.

| Gate | What the grader checks | Invariants |
| --- | --- | --- |
| A1 | Build and normal tests, real client discovery, celld authority fields, positive and negative readiness, filesystem calls and dashboard, and optional structured output stored and independently fetched | I6 |
| A2 | Two workspaces share one recipient. Scoped polls must equal the independent journal in order, IDs, timestamps and payload. Invalid selectors, crossed cursors, non-impact rows and changes with no matching intent exercise the exclusions. Cell snapshots and journal rows must agree before and after read-only operations | I1, I2, I3 |
| A3 | Small batches, off-target rows, disconnection, a discarded response, a repeated writer command, Hub restart, cell outage and recovery, an explicit history gap, and a recipient's reconciliation with pending work | I2, I4, I6 |
| A4 | Separate interruptions after the channel post and after acknowledgement. Capture redelivery and recovery in the actual recipient. The direct journal and intermediate/final state must show one intended post, one accepted acknowledgement and one resolution with the revised output | I3, I5 |
| A5 | Correlate the real fast-agent writer, committed change, scoped poll, open MCPJam Playground occurrence, model turn, independent Hub reads, shared channel, acknowledgement and stored output. Compare the writer-scoped poll with the cell oracle | I7 |

## Running the adapter checks

The runner starts a filesystem-only Hub on loopback and creates a disposable Docker Compose project from the repository's celld canary configuration. A3 stops and restarts services in that project. The runner preserves the data across the fault and removes its project volumes at the end. Docker needs the pinned canary images. The modern endpoint defaults to `/mcp`. Pass `--mcp-path /your/path` for a split transport on the Hub service. The modern client must be able to call the Hub tools and poll Events from that endpoint.

`--setup-probe` is an executable wrapper for the setup procedure a release would actually use. The runner tests the healthy celld Hub, a filesystem-only Hub, and two deliberately altered MCP responses. Each altered response invalidates one of the returned authority fields while preserving the other. When the relay cannot observe the fault reaching setup, the check stays unverified. The runner invokes the probe on disposable endpoints with `RFC0002_HUB_URL`, `RFC0002_MCP_URL`, and `RFC0002_RUN_ID` in its environment. Return zero when that procedure reports ready. For an explicit rejection, preserve its diagnostic and return nonzero. A probe that simply inspects the supplied URL or reimplements the grader's authority check provides no evidence about release setup. The probe belongs to the implementation being assessed.

The SHA check compares the implementation tree with Git HEAD before and after the run. Changes to documentation and the RFC 0002 graders can coexist with grading. Uncommitted implementation changes leave revision attribution blocked.

## Capturing recipient behavior

Capture actual clients and the authoritative cell from a verifier-controlled run of the assessed revision. Use a fresh correlation ID and workspace for each scenario. The offline graders join independent sources and validate order, contents, command IDs, counts and readbacks. Their verdict depends on the provenance of the supplied captures. A fabricated set of mutually consistent files can reproduce those joins. Keep the verifier and its original artifacts under the release reviewer's control.

- [A3 recipient gap capture](gap-evidence.md)
- [A4 interrupted-recipient captures](partial-evidence.md)
- [A5 live MCPJam capture](live-evidence.md)

## Testing the graders

```sh
node --test graders/rfc0002/*.test.mjs
```

These tests exercise the graders using controlled observations and deliberate invariant violations. Their result is independent of the implementation verdict in `report.json`. Release automation can use the exit status of `grade.mjs`.

The acceptance contract is RFC 0002, *AgentCAD impact handoff over MCP Events*.
