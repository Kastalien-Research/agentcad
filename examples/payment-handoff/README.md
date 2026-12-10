# Payment contract handoff

Codex owns a payment identifier schema and its integration check. Claude Code
owns the API adapter that consumes the identifier. Changing the identifier from
an integer to a UUIDv7 string wakes Claude. When Claude records its revised
error response, that change wakes the original Codex thread.

This walkthrough uses explicit session bindings so you can inspect the watcher
traces. Start the Hub with celld and use MCPJam CLI 7.1.0 with Node
`^22.23.4`, `^24.22.1`, or `>=26.12.1`. Install the Codex impact plugin from
the AgentCAD checkout and trust its startup hooks in Codex if prompted.
[Run the Hub](../../README.md#run-the-hub-separately)

```sh
npm install -g @mcpjam/cli@7.1.0
codex plugin marketplace add "$PWD"
codex plugin add agentcad-impact@agentcad
```

## Prepare the example

Use a facilitator terminal in the AgentCAD checkout. The setup script writes
briefs and bindings for this payment scenario.

```sh
export HUB_MCP_URL=http://127.0.0.1:1731/mcp/modern
export DEMO_DIR="$PWD/.tmp-hubdata/payment-$(date +%s)"
node examples/payment-handoff/ide.mjs prepare --dir "$DEMO_DIR" --url "$HUB_MCP_URL"
printf '%s\n' "$DEMO_DIR"
```

Set `DEMO_DIR` to that printed absolute path in each client terminal. Run the
following commands from the AgentCAD checkout unless a command changes directory.

## Start the schema owner in Codex

```sh
export AGENTCAD_CODEX_BINDING="$DEMO_DIR/codex.json"
codex --approve-for-me --enable mcp_2026_07_28 \
  -c 'mcp_servers.agentcad.url="http://127.0.0.1:1731/mcp/modern"' \
  app-server --listen ws://127.0.0.1:18982
```

In another terminal, open `codex --remote ws://127.0.0.1:18982`. This example
uses Codex’s automatic tool approval review. Give the session the contents of
`$DEMO_DIR/codex-setup.md` and let it finish. In the facilitator terminal, set
`WORKSPACE_ID` and `CODEX_AGENT_ID` from its reply and `THREAD_ID` to its Codex
session ID. Bind the thread to its workspace.

```sh
node examples/payment-handoff/ide.mjs bind-codex --dir "$DEMO_DIR" \
  --workspace "$WORKSPACE_ID" --agent "$CODEX_AGENT_ID" \
  --app-server ws://127.0.0.1:18982 --thread "$THREAD_ID"
```

To reopen the same loaded thread, use
`codex resume --remote ws://127.0.0.1:18982 "$THREAD_ID"`.

## Start the adapter owner in Claude Code

Open another terminal. The example uses an empty directory and gives Claude
access to the two Hub tools.

```sh
export AGENTCAD_CLAUDE_BINDING="$DEMO_DIR/claude.json"
export AGENTCAD_PLUGIN="$PWD/plugins/agentcad-impact"
cd "$(mktemp -d)"
claude --tools "" --setting-sources user --plugin-dir "$AGENTCAD_PLUGIN" \
  --strict-mcp-config --mcp-config "$DEMO_DIR/mcp.json" \
  --allowedTools mcp__agentcad__thoughtbox_search mcp__agentcad__thoughtbox_execute
```

Paste the contents of `$DEMO_DIR/claude-setup.md` into Claude. Wait for it to
claim the adapter problem, publish its initial integer design, and finish the
turn. In the facilitator terminal, bind Claude to its claimed problem.

```sh
node examples/payment-handoff/ide.mjs bind-claude --dir "$DEMO_DIR"
```

Look for `bootstrapped` in both `codex.json.watch.ndjson` and
`claude.json.watch.ndjson` under `DEMO_DIR`.

## Trigger the handoff

Ask Codex to change `paymentMethodId` from integer to UUIDv7 string, publish
the schema, and record the blocking contract change. Claude receives the
impact and decides the HTTP status and error code for a malformed identifier.
When Claude publishes that contract change, Codex receives a second impact
and revises its integration expectation.

```sh
node examples/payment-handoff/ide.mjs readback --dir "$DEMO_DIR"
```

Open `$DEMO_DIR/hub-readbacks.json` for both problem statuses, saved designs,
channel replies, and triggering change IDs. Run the command again to refresh
it. The watcher logs record delivery errors and stopped watchers.

## Other ways to run the example

- Use MCPJam Inspector to watch the handoff in a browser, or freeze the owners’
  compatibility decision for a builder. [Playground walkthrough](playground.md)
- Run a command-line recipient, restart it, and continue from its saved cursor.
  [Fast Agent walkthrough](fast-agent.md)
