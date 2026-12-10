# Resume a fast-agent recipient

This example uses the fast-agent MCP client for both roles. The recipient saves
its cursor and unfinished work so it can continue after a restart. Start the Hub
with celld and run the commands from the AgentCAD checkout using `uv` and Python
3.13 or newer. [Docker quick start](../../README.md#run-the-hub-separately)

```sh
export HUB_MCP_URL=http://127.0.0.1:1731/mcp/modern
export RUN_DIR="$(mktemp -d)"
echo "$RUN_DIR"
uv run examples/payment-handoff/writer.py --mode change-only --url "$HUB_MCP_URL" | tee "$RUN_DIR/writer.jsonl"
```

After `writer-ready`, set the same `RUN_DIR` and `HUB_MCP_URL` in the second
terminal and start the recipient.

```sh
uv run examples/payment-handoff/recipient.py setup --url "$HUB_MCP_URL" \
  --state "$RUN_DIR/recipient.json" --writer-ready "$RUN_DIR/writer.jsonl"
uv run examples/payment-handoff/recipient.py run --url "$HUB_MCP_URL" \
  --state "$RUN_DIR/recipient.json"
```

Type `commit` in the writer terminal after `consumer-ready`. The recipient
reads the change, posts a reply, acknowledges the impact and saves its revised
design. To resume it after a restart, repeat the `run` command with the same
state file.
