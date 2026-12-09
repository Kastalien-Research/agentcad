# Run the fast-agent to Playground checkpoint

Use a private celld v0.1.0 canary with the Hub pointed at its cell endpoint.
The filesystem setup and the cell startup commands are in
[the canary guide](celld-canary-native-proof.md). Use a fresh workspace for each run.

1. Start the built Hub with `HOST=127.0.0.1`, a dedicated `HUB_DATA_DIR`,
   `HUB_CELLD_REQUIRED=true` and `HUB_CELLD_ENDPOINTS`. To capture the SDK
   calls made by model-generated JavaScript, set `HUB_TRACE_DISPATCH=1` and
   save stderr privately. The log includes the actual Hub arguments and results.
2. Run `scripts/release-setup "$MODERN_MCP_URL"` against the built Hub. It
   creates a disposable preflight workspace and checks both celld authority
   fields. Use another fresh workspace for the handoff. Connect local MCPJam Inspector 3.28.0 to the Hub using a server named
   `agentcad`, type `http` and URL `http://127.0.0.1:<hub-port>/mcp/modern`.
   Start Inspector with `--config <file> --json` and save its startup JSON
   lines to a private file. The ready URL contains its local access token.
   Open the ready URL in a dedicated local Chromium session with loopback
   debugging enabled, for example `chromium --user-data-dir="$RUN_DIR/chromium"
   --remote-debugging-address=127.0.0.1 --remote-debugging-port=9223`.
   Use one Inspector tab and set `INSPECTOR_ORIGIN` to its HTTP origin.
   Use a dedicated MCPJam project with a single connected Hub. Check that the
   Playground tool list shows that server for both `thoughtbox_search` and
   `thoughtbox_execute`. Connections to two Hubs can give the model duplicate
   tool names backed by different durable agent registries.
3. Start the writer in an IDE terminal. Leave it waiting after `writer-ready`.

   ```sh
   uv run scripts/rfc0002-writer.py --url "$MODERN_MCP_URL" | tee "$RUN_DIR/writer.jsonl"
   ```

4. Open a fresh Playground conversation. From a second terminal, have the
   same Inspector connection register the API consumer, join the workspace,
   claim its problem and publish its initial integer design.

   ```sh
   python3 scripts/rfc0002-playground-setup.py \
     --writer-ready "$RUN_DIR/writer.jsonl" --inspector-ready "$RUN_DIR/inspector.jsonl" \
     | tee "$RUN_DIR/consumer-ready.json"
   ```

5. Select the stock **MCPJam** client template and a tool-capable model.
   In **Events → Connect event**, choose `impact_detected`. Paste the printed
   workspace ID, agent ID and standing instructions. Choose **Poll**. Before
   pressing **Connect**, arm the setup helper from another terminal.

   ```sh
   uv run scripts/rfc0002-bind-playground.py \
     --cdp-url http://127.0.0.1:9223 --inspector-origin "$INSPECTOR_ORIGIN" \
     --consumer-ready "$RUN_DIR/consumer-ready.json"
   ```

   At `ready-for-connect`, press **Connect** once and leave Playground open.
   The helper observes the stock form submission and provisions the poll record
   through Inspector’s local API with `profile: "beta@c77b843"` during that
   gesture. It forwards the original form submission unchanged. Inspector 3.28.0
   reuses the record for the same project, server, event, arguments, mode and
   host. The helper fails if the two native responses return different IDs or
   fields. A new workspace avoids reusing an earlier unprofiled record.

   Before releasing the writer, the independent recorder must see the open
   conversation bound to that subscription ID, the pinned profile in its native
   view and a completed recipient bootstrap with an empty array and a cursor.
   Retain the timing of the Connect interaction, both Inspector requests and
   the original MCP exchanges. Leave the recipient untouched after the click.
6. Type `commit` in the writer terminal. Watch Playground receive the impact
   and start its own turn. Use its trace to see the recipient call
   `tb.hub.listImpacts` and `tb.hub.readWorkspaceEvents`. Keep the writer
   running until `writer-read-channel` identifies the recipient's actual
   message. Independently read the resolved problem from the Hub and compare
   it with the cell. For the default change, `paymentMethodIdType` should be
   `string` and `sourceImpactId` should equal the delivered impact ID. Read
   `paymentMethodIdFormat` and the channel explanation together to see how
   the adapter treats UUID version 7.

Read the cell independently at `/v1/workspaces/<workspaceId>/snapshot` and
`/v1/workspaces/<workspaceId>/events?after=0&limit=1000`. The poll's event
ID and timestamp must match the committed `impact_detected` row. Its single
`impactId` must select the recipient's impact, whose `changeId` identifies
the writer's `work_change_recorded` row in the recipient's read. Retain the
commit, cell rows, poll, inbox occurrence and Playground turn trace together.

The [IDE and recovery walkthrough](rfc0002-ide.md) covers the two-way demo,
the fast-agent recipient and the attended compatibility build.
