# Run RFC 0002 from the IDE

Use a private celld v0.1.0 canary and the same built Hub throughout a run.
Set `HUB_MCP_URL` to its modern endpoint. Both `/mcp/modern` and
`/mcp/modern/mcp` reach it. Each capture uses a new workspace and run ID.

## Recover an interrupted fast-agent recipient

For each gap or interruption run, give the writer and recipient their own
recorder endpoints. Start the writer in change-only mode and leave it waiting
for the recipient's empty bootstrap. In this mode the writer commits the change
and exits. The recipient owns the poll stream throughout the capture.

```sh
uv run scripts/rfc0002-writer.py --mode change-only --url "$WRITER_URL" | tee "$RUN_DIR/writer.jsonl"
```

Run setup in a second terminal. For the A3 and A4 captures, follow the
scenario-specific commands below after setup. For an uninterrupted handoff,
start the recipient's `run` command.

```sh
uv run scripts/rfc0002-recipient.py setup --url "$RECIPIENT_URL" --state "$RUN_DIR/recipient.json" --writer-ready "$RUN_DIR/writer.jsonl"
uv run scripts/rfc0002-recipient.py run --url "$RECIPIENT_URL" --state "$RUN_DIR/recipient.json"
```

After `consumer-ready`, type `commit` in the writer terminal. The consumer
reads the matched impact and committed change through MCP. Its payment adapter
interprets a declared field change such as “paymentMethodId changes from
integer to UUIDv7 string” against its claimed design. It saves the exact
business commands before applying them. A change the adapter cannot interpret
stops the run with its last accepted cursor available for recovery.

For A3, end the setup process after bootstrap, commit the change, and record
the pending cell snapshot and journal. Run `once --max-age-ms 0` in place of
`run`, then run `once` again with the same state file and URL. Inspect the
truncated page, the consumer's pending-impact read and the next accepted poll.

For A4, use `once --step-effects`. The recipient announces each prepared
mutation and waits for `continue` on stdin. Capture the initial snapshot.
Terminate the process after the committed post, before permitting acknowledgement.
In a separate fresh workspace, terminate after the committed acknowledgement,
before permitting resolution. Record the interrupted snapshot. Run `once`
again, then `replay` with the same durable state. Inspect all three snapshots,
the new turn IDs and the final journal. A replay obtains the resolved artifact
through the Hub. Protect the state file and retain it across process exits.

## Open the Codex and Claude Code sessions

Install `@mcpjam/cli@7.1.0` for Node `^22.23.4 || ^24.22.1 || >=26.12.1`.
Put that Node and CLI on each terminal's PATH. You can set `MCPJAM_BIN` and
`CODEX_BIN` to select specific executables. Use a Codex build supporting
`codex queue --remote` and a Claude Code build supporting plugin monitors.

```sh
export DEMO_DIR="$PWD/.tmp-hubdata/rfc0002/visitor-$(date +%s)"
export CODEX_APP_SERVER=ws://127.0.0.1:18982
node scripts/rfc0002-ide.mjs prepare --dir "$DEMO_DIR" --url "$HUB_MCP_URL"
codex --approve-for-me --enable mcp_2026_07_28 -c "mcp_servers.agentcad.url=\"$HUB_MCP_URL\"" app-server --listen "$CODEX_APP_SERVER"
```

The app-server command enables native automatic tool approval review.
In another IDE terminal open `codex --remote "$CODEX_APP_SERVER"`. To reopen a
loaded thread, use `codex resume --remote "$CODEX_APP_SERVER" "$THREAD_ID"`. Give
that thread the generated `codex-setup.md`. Record its thread ID, the
workspace ID and its durable agent ID. The two claimed Codex problems
are the schema and the integration check.

```sh
node scripts/rfc0002-ide.mjs bind-codex --dir "$DEMO_DIR" --workspace "$WORKSPACE_ID" --agent "$CODEX_AGENT_ID" --app-server "$CODEX_APP_SERVER" --thread "$THREAD_ID"
node scripts/rfc0002/ide-watch.mjs codex "$DEMO_DIR/codex.json"
```

Open Claude in its own IDE terminal. Its dedicated profile uses the plugin
monitor as the sole wake source. An empty demo directory and the two named
MCP tools are sufficient for this role. Give Claude the generated `claude-setup.md` and let it claim its API
adapter problem and publish the initial integer design.

```sh
export AGENTCAD_CLAUDE_BINDING="$DEMO_DIR/claude.json"
export AGENTCAD_PLUGIN="$PWD/scripts/rfc0002"
cd "$(mktemp -d)"
claude --tools "" --setting-sources user --plugin-dir "$AGENTCAD_PLUGIN" --strict-mcp-config --mcp-config "$DEMO_DIR/mcp.json" --allowedTools mcp__agentcad__thoughtbox_search mcp__agentcad__thoughtbox_execute
```

Run `node scripts/rfc0002-ide.mjs bind-claude --dir "$DEMO_DIR"` in the
facilitator terminal. Inspect both `*.watch.ndjson` files for the empty
bootstrap and its cursor. Verify that Claude's setup turn has ended.

**Give Codex one kickoff.** Ask it to change `paymentMethodId` from integer
to UUIDv7 string, publish its schema and record the blocking contract change.
Watch Claude receive the targeted notice, investigate the change and decide
how its adapter handles malformed identifiers. Claude publishes its actual
HTTP status and error code and commits that second contract change. Watch the
reverse notice start a new turn in the original Codex thread.

```sh
node scripts/rfc0002-ide.mjs readback --dir "$DEMO_DIR"
```

Compare `hub-readbacks.json` with the two CLI poll traces and the native host
conversations. For each direction, retain the previous turn ending, the new
model turn, impact and change reads, channel explanation, acknowledgement and
resolved design. For Codex, check the integration result against Claude's
actual response. A gap, failed queue or stopped watcher is visible in the
watch trace. Use fast-agent for the restart and partial-action evidence.

To demonstrate either IDE writer with Playground, open a fresh scenario and
give Codex or Claude the schema-owner setup in its native session. Have the
writer register, create and verify celld, claim the schema problem and declare
its write intent. Save the returned IDs as a `writer-ready` JSON line with
`runId`, `workspaceId`, `agentId`, `problemId`, `scope` and `contractRef`.
Use the Playground setup and subscription from the
[checkpoint walkthrough](rfc0002-playground-checkpoint.md). After its empty
bootstrap, give the IDE writer the one schema change. Have it read the
recipient's actual channel explanation. Repeat with the other IDE writer.

## Make the v1 compatibility ruling and build the designs

Use a fresh attended Playground run. Ask the two owners how a v1 consumer
can still receive the integer previously assigned to this payment. Let the
owners explain their alternatives in the problem's shared channel. The visitor
chooses a producer-owned alias or an adapter-owned lookup. Record the actual
ruling in that channel and retain its message ID.

Have the raiser read the disposition. Both owners post their confirmation
citing that ID, and resolve their designs with buildable input, output,
mapping and error behavior. Each design includes `rulingMessageId` and
`v1MappingOwner` (`producer` or `adapter`). Keep the native read showing
what the raiser saw with the attended evidence.

```sh
node scripts/rfc0002-compat.mjs freeze --url "$HUB_MCP_URL" --workspace "$WORKSPACE_ID" --reader "$READER_AGENT_ID" --producer "$PRODUCER_PROBLEM" --consumer "$CONSUMER_PROBLEM" --ruling "$RULING_MESSAGE_ID" --out "$FROZEN_DIR"
```

Give a fresh builder in a clean checkout only the four files inside
`builder-packet`. They contain the two frozen designs, build instructions
and one payment case. After the builder commits both components, invoke the checker.

```sh
node scripts/rfc0002-compat.mjs check --packet "$FROZEN_DIR/builder-packet" --checkout "$BUILDER_CHECKOUT" --out "$FROZEN_DIR/build-result.json"
```

The report joins the frozen design revisions to the build revision, exit
status and observed values. Inspect the producer and consumer boundaries,
then the builder's source, to confirm which component owns the mapping.

## Submit release evidence

Submit the full candidate Git SHA and `scripts/release-setup`. The reviewer
uses an independently approved verifier and its own Docker and evidence store.
Preflight discovery before opening any evidence episode. Run the pinned native
writer's connection procedure against the direct modern Hub and a disposable
writer lane issued by the same recorder configuration.

```sh
uv run scripts/rfc0002-discover.py --url "$MODERN_MCP_URL"
uv run scripts/rfc0002-discover.py --url "$PREFLIGHT_WRITER_LANE"
```

Both should print `discovery-complete`. As a negative control, point the probe
at the reachable Hub's `/health` URL and require a nonzero exit. The probe
uses the writer's actual client and performs only discovery. A passing direct
probe and failing lane probe localize the difference to the recorded route.
Compare the actual path, protocol headers, JSON-RPC request ID and response
at each hop. Once both discovery checks pass, run the following positive
control on a disposable celld-backed reviewer lane. It registers a new
identity, creates and verifies a celld workspace, and checks that its scoped
first poll returns a usable cursor and an empty page.

```sh
uv run scripts/rfc0002-discover.py --bootstrap --url "$PREFLIGHT_WRITER_LANE"
```

Require `bootstrap-complete` on celld. On a filesystem-only control, the
same command must fail before announcing `bootstrap-complete`. Keep lane
URLs and credentials private. Before grading, qualify the reviewer pin
against both legal bootstrap encodings, an unissued resume cursor and a
bootstrap that incorrectly returns old events.

From a clean reviewer checkout at the independently approved `VERIFIER_SHA`,
fetch the submitted `CANDIDATE_SHA` into that checkout's Git object database.
Use full 40-character commit SHAs. Set `EVIDENCE_ROOT` to an absolute path
outside the checkout and create it as a private, reviewer-owned directory.
The setup probe path is relative to the candidate tree.
[Reviewer setup](../graders/rfc0002/official/README.md)

```sh
install -d -m 700 "$EVIDENCE_ROOT"
node graders/rfc0002/official/grade.mjs \
  --verifier "$VERIFIER_SHA" --candidate "$CANDIDATE_SHA" \
  --evidence-dir "$EVIDENCE_ROOT" --mcp-path /mcp/modern/mcp \
  --setup-probe scripts/release-setup --observe
```

During this run, follow the recorder prompts for four fresh episodes covering
the gap, both interruptions and the stock fast-agent to Playground handoff.
Give each episode a new workspace and run ID. Keep fast-agent's original first
poll, including its omitted cursor.
[Episode capture instructions](../graders/rfc0002/official/observing.md)

For the outage exercise, retain the first direct response from the restored
workspace after service health returns. If the owner route is temporarily
unavailable, record elapsed time and every response until the snapshot and
complete journal are readable, or until the readiness deadline expires.
Compare against the pre-outage state and journal. A later successful read is
diagnostic evidence if the pinned verifier failed its first read.

Retain the original observations in the reviewer's private evidence directory.
Accept the release when the official command exits zero and its `report.json`
records A1–A5 passing for the submitted candidate and approved verifier SHAs.
Keep the autonomous and attended packets for the separate quality review.

To replay saved captures during development, follow the [local grader instructions](../graders/rfc0002/README.md).
