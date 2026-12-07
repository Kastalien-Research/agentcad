# A3 recipient history-gap capture

Use `--gap <file.json>` to supply the recipient's own behavior during a known history gap. The automatic A3 test also exercises the server through restart, outage and replay. This capture establishes who noticed the gap and read the missed work.

Use a fresh workspace and correlation ID. Declare an active recipient intent with that ID in `command.teamRunId`. Start an independent recorder before bootstrap. Retain all requests, responses and any reported caught-up transitions for the tested subscription until the recipient resumes polling. Record real client instance identities at the observation boundary and capture the writer and recipient separately.

1. Bootstrap the recipient with a null cursor. Interrupt polling and let the writer commit a change producing one pending impact for the recipient.
2. Use the verifier to read the celld snapshot directly from its workspace endpoint. Enumerate the persisted journal from sequence zero through that snapshot's `maxSequence`. Capture actual HTTP requests and successful responses. Keep the cell quiescent during these reads.
3. Resume the recipient with its stored cursor and a deliberately bounded replay, or after actual history loss. Capture the empty `truncated: true` response. Allow the recipient to reconcile from its own `listImpacts` read and to poll with the replacement cursor. Its read must return the independently observed pending work.
4. If the client emits a caught-up transition, record it. If it has no such signal, capture its reconciliation before its next empty terminal poll. This gives the grader an observable ordering without requiring a new client API.

The top-level JSON object has these fields.

| Field | Captured value |
| --- | --- |
| `revision`, `runId`, `workspaceId` | Full implementation commit SHA, fresh run correlation ID and returned celld workspace ID |
| `writer` | Object containing `instanceId` |
| `recipient` | Object containing `instanceId` and its durable `agentId` |
| `observations` | Array in actual observation order. `seq` starts at one and increases by one per entry |

| Observation | Required fields |
| --- | --- |
| MCP exchange | `kind: "mcp"`, `source: "writer"` or `"recipient"`, `instanceId`, `request` and `response`. Preserve the original JSON-RPC IDs, methods, arguments and results. For a nonliteral Code Mode submission, retain a correlated SDK dispatch span with `requestId`, `method`, `args` and `result` in `dispatch` |
| Cell snapshot and journal pages | `kind: "cell-snapshot"` or `"cell-events"`, `source: "verifier"`, `request: {method, url}`, `response: {status, body}`. Use the same cell endpoint. The snapshot precedes the bounded replay. Each journal page starts from the prior page's final sequence |
| Client caught-up transition, if emitted | `kind: "caught-up"`, `source: "recipient"`, `instanceId`, `scope: {workspaceId, agentId}` and `cursor` identifying the last accepted response |

Use the recorder's observed source of the read. A verifier issuing `listImpacts` on behalf of the recipient cannot establish that the recipient reconciled.
