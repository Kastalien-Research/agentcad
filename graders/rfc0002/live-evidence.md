# RFC 0002 live capture

Pass the sanitized A5 JSON capture to the release grader with `--live <file>`. The same capture provides the pinned-client portion of A1. Record a fresh, private celld workspace on the implementation revision under review. Record fast-agent 0.10.80, local MCPJam 3.28.0, the running Hub, the cell, and the dashboard during the same run. Keep the original sanitized logs with the release evidence.

The recorder and its retained inputs are part of the verifier's trust boundary. Obtain them independently of the candidate or from trusted CI. The grader compares observed records deterministically. An offline comparison cannot authenticate an operator who fabricates every source consistently. The self-tests use deliberately synthetic in-memory records and supply no release evidence.

## Run the controlled scenario

Use two independently launched clients. Register each once. Create the celld workspace, join it, create and claim both problems, and declare the two active intents with the same `command.teamRunId`. Record the consumer's integer design in its problem output or channel before bootstrap. Configure the event binding in a fresh local Playground conversation using its built-in system prompt. Set the standing instruction to the exact value produced by `standingInstruction(workspaceId, problemId, agentId)` in `live.mjs`. These fixed starting conditions let the grader detect an injected answer without judging arbitrary prompt prose.

Bootstrap the writer-scoped control poll and the recipient's configured Poll subscription before the fast-agent writer changes the contract. Leave the recipient Playground open and untouched. The writer must independently read the recipient's message from its problem channel. Capture the dashboard's rendered channel entry, the committed journal through head, and independent `listProblems` and `listImpacts` readbacks after resolution. The writer may read the API-consumer channel and reply there. A5 grades the recipient's explanation and the other client's ability to read it.

## Bundle

| Field | Source and shape |
| --- | --- |
| `revision`, `runId` | Full implementation Git SHA and fresh correlation ID used for both intents |
| `clients.fast-agent`, `clients.mcpjam` | Each contains the installed client `version`, distinct recorder-assigned process `instanceId`, and actual HTTP `endpoint`. MCPJam additionally supplies `locality: "local"` and negotiated `protocolVersion: "2026-07-28"`. Keep version and process-start logs with the original capture. |
| `journal` | `{source:"celld",workspaceId,snapshot,rows}`. Fetch all persisted `hub-event-v1` rows directly from the workspace cell in order. Keep the final native cell snapshot with its workspace ID, maxSequence and state. Its independently observed head bounds the rows. Each row retains its sequence, durable IDs, actor, timestamp and data. |
| `observations` | Complete ordered capture of the scenario. Number entries with consecutive `seq` values starting at 1. Record exchanges at response completion. Buffering log sources during capture preserves the causal order of delivery, model actions and observations. Each entry has `source` and `kind`. |

### MCP exchanges

Use `{seq, source, kind:"mcp", instanceId, request, response}` for fast-agent and MCPJam. Use source `verifier` for independent final Hub reads. Retain the JSON-RPC bodies including request and response IDs, exact arguments, result content, and per-request protocol negotiation. Each Playground tool call belonging to the live turn also carries its observed `turnId`. Retain all polled pages in each scope including empty pages. MCPJam bootstraps with a null cursor. fast-agent 0.10.80 serializes the same starting position by omitting the field. Each subsequent poll carries the preceding successful cursor.

The decoder handles a single direct `tb.hub.method(JSON_ARGS)` in a code-mode submission. Dynamic JavaScript needs an independent dispatch trace for that invocation, stored as `dispatch: {requestId, method, args, result}` on the exchange. Capture the actual method called by the sandbox, its evaluated argument object and returned object. Use one measured Hub operation per code-mode call for this acceptance scenario. The complete tool response must be visible to the model. The grader never executes the submitted JavaScript.

### Playground and dashboard observations

All Playground records use source `mcpjam`. Read the native subscription and feed objects without relabeling their origins. Conversation messages below use a small lossless normalization of the relevant text, tool-call arguments and tool results. Retain the full underlying provider and UI captures. An operator interaction or extra model prompt during the monitored turn must be included and causes the gate to fail.

| Kind | Content |
| --- | --- |
| `playground` | Open conversation snapshot with `conversationId`, `serverName`, `instructions`, `systemOrigin: "mcpjam-default"`, the full built-in `system` prompt, initial `messages: []`, and the actual MCPJam `subscription` view. The view includes its logical ID, arguments, desired state, mode and profile `beta@c77b843`. Capture this before the writer acts. |
| `occurrence` | `entry` from the local MCPJam Occurrences feed. Keep its native `kind`, `origin`, `logicalSubscriptionId`, `eventId`, `name`, `timestamp`, `receivedAt` and `data`. A live entry has origin `poll`. |
| `turn` | Model invocation with `turnId`, `conversationId`, actual `model`, system prompt, input `messages` and the native `eventAtTurn` object. MCPJam's event card is a user message. Its content is the exact text emitted by the pinned Playground. The turn identifies its origin as `server` and delivery as `poll`. |
| `conversation` | Completed Playground transcript with the same conversation/turn/model identifiers. Preserve the initial input and append generated messages in order. An assistant tool-call message has `{role:"assistant", toolCalls:[{id,name,arguments}]}`. A corresponding tool result has `{role:"tool", toolCallId, result}`, where `result` is the actual provider-visible value. Preserve a JSON or text envelope (`{type,value}`), serialized JSON, or the plain result value observed. MCPJam’s default single-Hub emulated client uses the bare MCP tool name. It removes protocol `_meta` from model-visible JSON. Its measured host policies may expose the literal content text instead. Normalize provider-specific tool message roles or content-part wrappers by extracting only the observed value. Never add fields or reassemble an MCP object from the network log. Retain the original provider messages and wire responses. Free assistant prose uses `{role:"assistant",content}`. Include all model steps. |
| `channel` | Use source `dashboard`. Capture `workspaceId` and rendered `rows:[{problemId,agentId,content}]` from the open dashboard. The row must join to the exact recipient-authored durable message and the writer's independent channel read. |

A completed demonstration requires the actual change summary, impact and matching reasons in the recipient's independent tool results. The English channel check looks for the affected identifier, its new representation and an API implication or question. Business completion comes from the matching accepted acknowledgement, current intent generation and resolved problem output in the cell and separate Hub readbacks. The gate checks observed behavior on this run and does not measure a model's general reasoning ability.

The native MCPJam shapes and event-card construction are available in its tagged source. [Subscription and feed views](https://github.com/MCPJam/inspector/blob/v3.28.0/mcpjam-inspector/shared/events-api.ts) · [Turn identity](https://github.com/MCPJam/inspector/blob/v3.28.0/mcpjam-inspector/shared/event-at-turn.ts) · [Playground event card](https://github.com/MCPJam/inspector/blob/v3.28.0/mcpjam-inspector/shared/event-turn-parts.ts) · [Tool names and model output](https://github.com/MCPJam/inspector/blob/v3.28.0/sdk/src/mcp-client-manager/tool-converters.ts) · [Text output rules](https://github.com/MCPJam/inspector/blob/v3.28.0/sdk/src/mcp-client-manager/tool-result-rule.ts)
