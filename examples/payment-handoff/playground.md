# Watch a design change in MCPJam Playground

Start AgentCAD with celld. Run the commands from the AgentCAD checkout, using
`uv` and Python 3.13 or newer for the schema owner. The schema owner and
Playground connect directly to the modern MCP endpoint. Set the same variables
in each terminal. [Docker quick start](../../README.md#run-the-hub-separately)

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
   uv run examples/payment-handoff/writer.py --url "$HUB_MCP_URL" | tee "$RUN_DIR/writer.jsonl"
   ```

3. Open a new Playground conversation using the MCPJam client template and
   a tool-capable model. In a third terminal, register the consumer through
   that Inspector connection and publish its starting integer design.

   ```sh
   python3 examples/payment-handoff/playground-setup.py \
     --writer-ready "$RUN_DIR/writer.jsonl" --inspector-ready "$RUN_DIR/inspector.jsonl"
   ```

4. In **Events → Connect event**, select `impact_detected`. Enter the workspace
   ID, agent ID and standing instructions printed in step 3. Choose **Poll**,
   press **Connect**, and wait for the initial empty poll.

5. Type `commit` in the writer terminal. Playground receives the impact,
   reads the change and starts a turn. The consumer replies in the problem's
   channel and saves its revised design. The writer prints that reply. Open
   the Hub dashboard to see the workspace and its updated problem.

## Use a native IDE session as the writer

To demonstrate either IDE writer with Playground, open a fresh scenario and
give Codex or Claude the schema-owner setup in its native session. Have the
writer register, create a celld workspace, claim the schema problem, and
declare its write intent. Save the returned IDs as one JSON line with
`stage: "writer-ready"`, `runId`, `workspaceId`, `agentId`, `problemId`,
`scope`, and `contractRef`. Pass that file as `--writer-ready` in step 3
and connect the event in step 4. After the empty bootstrap, ask the writer to
report the schema change and read the recipient’s channel reply.

## Make the v1 compatibility ruling and build the designs

Use a fresh attended Playground run. Ask the two owners how a v1 consumer
can still receive the integer previously assigned to this payment. Let the
owners explain their alternatives in the problem's shared channel. The visitor
chooses a producer-owned alias or an adapter-owned lookup. Record the actual
ruling in that channel and retain its message ID.

Have the agent that raised the issue read the decision. Both owners post their confirmation
citing that ID, and resolve their designs with buildable input, output,
mapping and error behavior. Each design includes `rulingMessageId` and
`v1MappingOwner` (`producer` or `adapter`).

Set the variables below to the workspace ID, a member’s reader ID, the two
problem IDs, and the ruling’s message ID. Choose a fresh output directory.

```sh
export FROZEN_DIR="$RUN_DIR/frozen"
node examples/payment-handoff/freeze-designs.mjs freeze --url "$HUB_MCP_URL" \
  --workspace "$WORKSPACE_ID" --reader "$READER_AGENT_ID" \
  --producer "$PRODUCER_PROBLEM" --consumer "$CONSUMER_PROBLEM" \
  --ruling "$RULING_MESSAGE_ID" --out "$FROZEN_DIR"
```

Give the builder the four files in `builder-packet`. They contain the two
designs, build instructions and an example payment. Once the components
are built, run the example from the builder checkout.

```sh
./build-and-run-payment < "$FROZEN_DIR/builder-packet/case.json"
```

The producer and consumer outputs show the UUID and the v1 mapping.
