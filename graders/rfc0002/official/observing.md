# Collect reviewer-owned evidence

Run the official verifier from the clean, pinned reviewer checkout. Give the reviewer a separate OS account or execution environment from the build agents. The reviewer owns the evidence directory, terminals, actual client sessions, and any client-observation adapter. The candidate runs in the isolated product environment. Give only the role-specific relay URL to each observed client and keep the reviewer control stream and client credentials private.

## Supervise the four hard-grader episodes

Pass `--observe` to the official hard grader. It starts the product stack, runs the automated checks, and holds the live stack open for a local observation session. The recorder reads one JSON control object per line on the reviewer's standard input. It emits JSON records on standard error. A reviewer terminal or a reviewer-owned adapter can drive this protocol. No control endpoint is exposed to the product. Without `--observe`, missing A3–A5 captures stay unverified.

Use separate fresh sessions for the gap, interrupted post, interrupted acknowledgement, and autonomous Playground handoff. The operating procedures describe the timing and required fields. [A3 gap](../gap-evidence.md) · [A4 interruptions](../partial-evidence.md) · [A5 Playground](../live-evidence.md)

1. When the recorder prints `{"recorder":"ready",...}`, send `{"op":"begin","scenario":"gap"}`. Other scenarios are `post`, `acknowledgement`, and `live`. The reply contains a fresh `runId` and a private endpoint for each role. Configure each real, independently launched client with its own endpoint **before registration and bootstrap**. Use the returned run ID for each intent's `command.teamRunId`. The verifier assigns an instance ID to each lane. The reviewer must verify the process actually using it.
2. After workspace creation, send `{"op":"bind","workspaceId":"ID","recipientId":"AGENT-ID"}`. Only the gap scenario needs `recipientId`. The MCP relay records completed calls, their original JSON-RPC IDs and bodies, and response completion order. For A5, use the `verifier` lane to make the independent Hub readbacks required by the protocol.
3. At the specified cell observation boundaries send `{"op":"cell","stage":"final"}`. For the gap, take this snapshot and journal **while the impact is still pending, before bounded replay**. For each interrupted run, also send `before` immediately before the first business action and `interrupted` after recording the termination. The verifier fetches snapshots and journal pages from its own cell endpoint. Keep the workspace quiescent during each read.
4. Stop client polling and wait for in-flight calls to complete after the last required observations. Send `{"op":"finish"}` and wait for `finished` before beginning another scenario. Send `{"op":"done"}` when all available scenarios have finished. Skipped scenarios produce no bundle. An unfinished episode or a recorder error invalidates collection. One official invocation observes a single set of runs.

### Native client observations and interruptions

The reviewer collects client process logs, SDK telemetry, provider/Playground records and dashboard UI state at their named sources. Send records at the instant of observation. Normalized fields use the shape documented for the corresponding gate. Preserve the underlying **sanitized original** with each record. For example, a real version log and completed turn produce controls with these shapes (replace the placeholders with observed values).

```json
{"op":"client","source":"fast-agent","version":"0.10.80","original":"OBSERVED PROCESS START AND VERSION"}
{"op":"client","source":"mcpjam","version":"3.28.0","locality":"local","original":"OBSERVED PROCESS START AND VERSION"}
{"op":"native","source":"mcpjam","kind":"conversation","original":{"providerRecord":"ORIGINAL"},"fields":{"conversationId":"ID","turnId":"ID","model":"MODEL","messages":[]}}
```

- For A5, record `playground`, `occurrence`, `turn`, and `conversation` from MCPJam, and `channel` from the dashboard. A native `turn` sets the turn ID for following MCPJam calls. Record operator interventions with native kind `operator`. The autonomous gate rejects them. Capture via passive reviewer instrumentation after bootstrap.
- Where necessary, use `{"op":"turn","source":"recipient","turnId":"ID"}` before a measured turn and set `turnId` to `null` after it ends. Use actual native turn IDs. For A4, record `verifier/interruption` when the turn stops, with its observed termination, trigger and interrupted turn ID. If the client assigns the resumed turn ID later, omit `resumedTurnId` from this event. The recorder fills it from the first distinct recipient `turn` control following the interruption and retains the original timing of both observations. Optional native events are `recipient/delivery-suppressed` for A4 and `recipient/caught-up` for A3.
- For precise interruption timing, send `{"op":"hold","source":"recipient"}` before a sequence of calls. The relay reports each held RPC ID and method before forwarding. `{"op":"step","source":"recipient"}` forwards that single request and holds the next. `{"op":"resume","source":"recipient"}` releases the lane. Use this to take the before-snapshot and stop the actual recipient at the measured durable boundary. The recorder logs a held request cancelled by client disconnect. The reviewer must collect genuine termination evidence in addition to the network trace.
- Literal single-operation Code Mode calls are decoded from the wire. For a dynamic submission, send `{"op":"dispatch","source":"mcpjam","original":{...},"span":{"requestId":1,"method":"...","args":{...},"result":{...}}}` after the response. Collect that span using reviewer-controlled instrumentation at SDK dispatch. The recorder joins it to the actual request and compares its result with the observed response.
- The loopback relay supports unauthenticated HTTP MCP and forwards only protocol headers. It preserves the original JSON/SSE RPC body in `observations/<episode-run-id>/originals.ndjson` alongside reviewer controls and direct cell reads. Successful MCP requests appear as ordered observations on their own role's lane. Session establishment notifications and transport-only HTTP exchanges are retained in the originals. Bounded capture supports 16 MiB per message and 256 MiB per episode.

Native UI/turn records depend on the reviewer's attribution and normalization. A relay URL establishes which configured lane saw a call. Establishing which binary and model emitted it requires the actual independently controlled sessions and their startup and native logs. Supplying a client-authored narrative through the reviewer control stream would compromise this boundary. Keep originals available for independent review.

## Run the advisory review on a protected packet

In the completed private hard-grader run directory, the reviewer creates `episodes/<name>/` and places the files selected for that episode there. Use one UTF-8 .md, .txt, .json, or .ndjson file per artifact with unique base names. Include the brief, handed-off design, independent integration result, and observed exchange where available. Label excerpts and retain their full originals in the reviewer evidence store. The CLI includes every artifact in that episode directory and uses the four-axis rubric from the pinned reviewer checkout.

```sh
node graders/rfc0002/official/soft.mjs \
  --verifier "$VERIFIER_SHA" \
  --release-dir "$EVIDENCE_ROOT/$RELEASE_RUN_ID" \
  --episode autonomous-handoff \
  --primary other
```

Run the attended disagreement as its own episode. The reviewer can select `--judge claude|codex` and `--model MODEL`. The resulting `soft/<run-id>.json` records the candidate SHA, verifier SHA, hard run ID, episode, rubric digest, packet digests and judge identity. The reviewer owns the quality decision.
