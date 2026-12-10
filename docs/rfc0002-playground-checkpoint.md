# Watch a design change in MCPJam Playground

Start AgentCAD with celld using the [Docker quick start](../README.md#1-run-the-hub).
The schema owner and the Playground consumer connect directly to its modern
MCP endpoint. Set the same variables in each terminal.

```sh
export HUB_MCP_URL=http://127.0.0.1:1731/mcp/modern
export RUN_DIR="$PWD/.tmp-hubdata/playground"
mkdir -p -m 700 "$RUN_DIR"
```

1. Start local MCPJam Inspector. Open its private ready URL and connect the
   server named `agentcad` in the project you will use for the conversation.

   ```sh
   cat > "$RUN_DIR/inspector-config.json" <<CONFIG
   {"mcpServers":{"agentcad":{"type":"http","url":"$HUB_MCP_URL"}}}
   CONFIG
   npx --yes @mcpjam/inspector@3.28.0 --config "$RUN_DIR/inspector-config.json" --json | tee "$RUN_DIR/inspector.jsonl"
   ```

2. Start the schema owner in another terminal. Leave it waiting after
   `writer-ready`.

   ```sh
   uv run scripts/rfc0002-writer.py --url "$HUB_MCP_URL" | tee "$RUN_DIR/writer.jsonl"
   ```

3. Open a new Playground conversation using the MCPJam client template and
   a tool-capable model. In a third terminal, register the consumer through
   that Inspector connection and publish its starting integer design.

   ```sh
   python3 scripts/rfc0002-playground-setup.py \
     --writer-ready "$RUN_DIR/writer.jsonl" --inspector-ready "$RUN_DIR/inspector.jsonl"
   ```

4. In **Events → Connect event**, select `impact_detected`. Enter the workspace
   ID, agent ID and standing instructions printed in step 3. Choose **Poll**,
   press **Connect**, and wait for the initial empty poll.

5. Type `commit` in the writer terminal. Playground receives the impact,
   reads the change and starts a turn. The consumer replies in the problem's
   channel and saves its revised design. The writer prints that reply. Open
   the Hub dashboard to see the workspace and its updated problem.

The [IDE walkthrough](rfc0002-ide.md) covers using Codex and Claude Code
in the same workspace.
