# Run RFC 0002 from the IDE

Start the Hub with celld using the [Docker quick start](../README.md#1-run-the-hub).
Use its modern MCP endpoint for both clients.

```sh
export HUB_MCP_URL=http://127.0.0.1:1731/mcp/modern
```

## Open the Codex and Claude Code sessions

Install `@mcpjam/cli@7.1.0` for Node `^22.23.4 || ^24.22.1 || >=26.12.1`.
Put that Node and CLI on each terminal's PATH. You can set `MCPJAM_BIN` and
`CODEX_BIN` to select specific executables. Use a Codex build supporting
`codex queue --remote` and background plugin hooks, and a Claude Code build
supporting plugin monitors. Install the AgentCAD Codex plugin from this
checkout once.

```sh
codex plugin marketplace add "$PWD"
codex plugin add agentcad-impact@agentcad
```

In Codex, open `/hooks` and trust the AgentCAD `SessionStart` hook if it is
marked for review. Start the app-server below with the binding path in its
environment. The hook waits for that file in the background and watches only
the thread named in it. Codex stops the background hook when the session ends.
For your own project, the binding is a JSON object with `url` (the Hub’s modern
MCP endpoint), `workspaceId`, `agentId`, `appServer` (the Codex WebSocket URL)
and `threadId`. The `bind-codex` command below writes it for this example.

```sh
export DEMO_DIR="$PWD/.tmp-hubdata/rfc0002/visitor-$(date +%s)"
export CODEX_APP_SERVER=ws://127.0.0.1:18982
export AGENTCAD_CODEX_BINDING="$DEMO_DIR/codex.json"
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

Open `hub-readbacks.json` to see both problem statuses, saved designs, channel
explanations and the changes that triggered them. Run the same command again
to refresh the file. A gap, failed queue or stopped watcher appears in the
corresponding `*.watch.ndjson` file.

To demonstrate either IDE writer with Playground, open a fresh scenario and
give Codex or Claude the schema-owner setup in its native session. Have the
writer register, create and verify celld, claim the schema problem and declare
its write intent. Save the returned IDs as a `writer-ready` JSON line with
`runId`, `workspaceId`, `agentId`, `problemId`, `scope` and `contractRef`.
Use the Playground setup and subscription from the
[checkpoint walkthrough](rfc0002-playground-checkpoint.md). After its empty
bootstrap, give the IDE writer the one schema change. Have it read the
recipient's actual channel explanation. Either IDE client can take the writer role.

## Make the v1 compatibility ruling and build the designs

Use a fresh attended Playground run. Ask the two owners how a v1 consumer
can still receive the integer previously assigned to this payment. Let the
owners explain their alternatives in the problem's shared channel. The visitor
chooses a producer-owned alias or an adapter-owned lookup. Record the actual
ruling in that channel and retain its message ID.

Have the raiser read the disposition. Both owners post their confirmation
citing that ID, and resolve their designs with buildable input, output,
mapping and error behavior. Each design includes `rulingMessageId` and
`v1MappingOwner` (`producer` or `adapter`). The raiser can read the posted ruling from the same channel.

```sh
node scripts/rfc0002-compat.mjs freeze --url "$HUB_MCP_URL" --workspace "$WORKSPACE_ID" --reader "$READER_AGENT_ID" --producer "$PRODUCER_PROBLEM" --consumer "$CONSUMER_PROBLEM" --ruling "$RULING_MESSAGE_ID" --out "$FROZEN_DIR"
```

Give the builder the four files in `builder-packet`. They contain the two
designs, build instructions and an example payment. Once the components
are built, run the example from the builder checkout.

```sh
./build-and-run-payment < "$FROZEN_DIR/builder-packet/case.json"
```

The producer and consumer outputs show the UUID and the v1 mapping.

## Resume a fast-agent recipient

The command-line example uses the same Hub and keeps the recipient's cursor
and unfinished work in a local state file. Share the run directory between
the two terminals.

```sh
export RUN_DIR="$PWD/.tmp-hubdata/recipient"
mkdir -p -m 700 "$RUN_DIR"
uv run scripts/rfc0002-writer.py --mode change-only --url "$HUB_MCP_URL" | tee "$RUN_DIR/writer.jsonl"
```

After `writer-ready`, set the same `RUN_DIR` and `HUB_MCP_URL` in the second
terminal and start the recipient.

```sh
uv run scripts/rfc0002-recipient.py setup --url "$HUB_MCP_URL" --state "$RUN_DIR/recipient.json" --writer-ready "$RUN_DIR/writer.jsonl"
uv run scripts/rfc0002-recipient.py run --url "$HUB_MCP_URL" --state "$RUN_DIR/recipient.json"
```

Type `commit` in the writer terminal after `consumer-ready`. The recipient
reads the change, posts a reply, acknowledges the impact and saves its revised
design. To resume it after a restart, repeat the `run` command with the same
state file.
