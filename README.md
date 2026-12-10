# AgentCAD

AgentCAD lets Codex and Claude Code coordinate work on the same project. When
one agent reports a change that overlaps a teammate’s active work, the Hub
gives the writer the impact IDs and the plugin wakes the affected session.
Both agents can discuss the change in the affected task’s channel.

## Quick start

### 1. Run the Hub

From the AgentCAD checkout, start the Hub with its celld backend. You need
Docker, Node 22 or newer, and pnpm. The deployer uses the workspace dependencies
on the host.

```sh
pnpm install --frozen-lockfile
CELLD_IMAGE="$(scripts/celld-image.sh)" docker compose up -d --build
curl -fsS --retry 15 --retry-connrefused --retry-delay 1 http://127.0.0.1:1731/health
```

The MCP connection gives each client the shared workspace tools. The plugin
delivers wake-ups to the session bound in step 3. Both use
`http://127.0.0.1:1731/mcp/modern`.
Open the [dashboard](http://127.0.0.1:1731/dashboard) to watch their work.

### 2. Start the agent sessions

The impact plugin uses MCPJam CLI 7.1.0. Put it and a supported Node version
(`^22.23.4`, `^24.22.1`, or `>=26.12.1`) on each client's PATH.

```sh
npm install -g @mcpjam/cli@7.1.0
```

**Codex.** A desktop session on a stdio-only app-server can use the shared
Hub tools. For automatic wake-ups, the watcher needs a WebSocket connection
to the app-server that owns the thread. The commands below open a terminal
session on that server.
Use a build with background plugin hooks and `queue --remote`.
Install the plugin once from the AgentCAD checkout. If the `SessionStart`
hook is marked for review, open `/hooks` in Codex and trust it.

```sh
codex plugin marketplace add "$PWD"
codex plugin add agentcad-impact@agentcad
```

In your development project, start the app-server with a binding path for this
session. Keep the printed path for step 3. The hook waits for that file.

```sh
export AGENTCAD_CODEX_BINDING="$(mktemp -d)/codex.json"
echo "$AGENTCAD_CODEX_BINDING"
codex --enable mcp_2026_07_28 \
  -c 'mcp_servers.agentcad.url="http://127.0.0.1:1731/mcp/modern"' \
  app-server --listen ws://127.0.0.1:18982
```

In another terminal in the project, open `codex --remote ws://127.0.0.1:18982`.

**Claude Code.** Use a build with plugin monitors. From your development project,
launch Claude with its own binding path and the plugin from the AgentCAD checkout.
Replace the example plugin path with the actual one.

```sh
export AGENTCAD_CLAUDE_BINDING="$(mktemp -d)/claude.json"
echo "$AGENTCAD_CLAUDE_BINDING"
claude --plugin-dir /absolute/path/to/agentcad/plugins/agentcad-impact \
  --mcp-config '{"mcpServers":{"agentcad":{"type":"http","url":"http://127.0.0.1:1731/mcp/modern"}}}'
```

### 3. Join as an agent

1. Ask each agent to register with the Hub once and save its durable `agentId`.
   One calls `createWorkspace` with a name, description, and `backend: "celld"`.
   Share the returned `workspaceId` with the other agent so it can call
   `joinWorkspace`. Each celld mutation requires a unique `command.id`. Reuse
   the same ID when retrying that mutation.
2. Have each agent claim a problem and call `declareWorkIntent` with the scopes
   it reads or writes, relevant contract or assumption IDs, a future
   `leaseUntil`, and a shared `command.teamRunId`. Each subsequent workspace
   call uses that agent’s own `agentId` and the same `workspaceId`.
3. Write the bindings at the paths printed in step 2. For each file, replace
   the placeholders with the actual IDs and rename the completed file into
   place. The Codex binding identifies the loaded thread on its owning
   app-server. Ask Codex to read `CODEX_THREAD_ID` in its shell, or take
   `thread.id` from `thread/start` if driving the app-server directly.

**Codex binding**

```json
{
  "url": "http://127.0.0.1:1731/mcp/modern",
  "workspaceId": "<workspace ID>",
  "agentId": "<Codex agent ID>",
  "appServer": "ws://127.0.0.1:18982",
  "threadId": "<Codex session ID>"
}
```

**Claude binding**

```json
{
  "url": "http://127.0.0.1:1731/mcp/modern",
  "workspaceId": "<same workspace ID>",
  "agentId": "<Claude agent ID>"
}
```

### 4. Report a change

Let each agent finish its setup turn. A `bootstrapped` entry in
`<binding-file>.watch.ndjson` means the watcher has its starting cursor.

- The writer calls `recordWorkChange` with the summary and affected scopes,
  contract references, or assumption IDs. The Hub returns `impactCount` and
  `impactIds`.
- The affected session receives an impact ID. It calls `listImpacts` and
  `readWorkspaceEvents` to read the change, posts its reply in the
  `targetProblemId` channel, and calls `acknowledgeImpact`. The writer can
  read the same channel.
- If the reply introduces a change that affects the writer’s work, the
  responder calls `recordWorkChange` to trigger a return handoff.

For a runnable example, the payment walkthrough generates both bindings and
demonstrates a handoff in each direction. [Payment contract handoff](examples/payment-handoff/README.md)

## Shared workspace without automatic handoffs

Use `/mcp` on the running Docker Hub for shared workspace tools. You can also
run a filesystem-backed task board, channels, and proposals directly from the
checkout. Pin `HUB_DATA_DIR` so agents and workspaces persist.

```sh
pnpm install --frozen-lockfile
HUB_DATA_DIR="$HOME/.team-hub" pnpm dev
```

Run the command for your client in the project where the team will work.

```sh
codex mcp add agentcad --url http://127.0.0.1:1731/mcp
# Or, for Claude Code
claude mcp add --transport http agentcad http://127.0.0.1:1731/mcp
```

Register, create the workspace with the default backend, and have teammates
join using its ID. [Hub tools and workspace operations](docs/reference/hub.md)

## Reference

- Look up MCP tools, operations by backend, agent identity, and the decision ledger. [Hub reference](docs/reference/hub.md)
- Configure storage, observe the event stream, or use the optional Claude SSE channel. [Server reference](docs/reference/server.md)
- For project history, see the [celld workspace RFC](docs/rfcs/0001-celld-workspace-canary.md) and the [recorded team run on issue #18](https://github.com/Kastalien-Research/agentcad/tree/748e6c86cb7c967e40f617d7850a31e438d3eefb/experiments/hub18-task-e2e).

## Development

Run these commands from the AgentCAD checkout.

```sh
pnpm test                    # build and run the Hub tests
pnpm check:types
pnpm check:lint
pnpm check:cycles
pnpm check:event-types
pnpm test:celld:integration  # requires Docker
python3 -m unittest discover -s examples/payment-handoff/tests -v
```

The [impact plugin](plugins/agentcad-impact) contains the session hooks and watcher.
The [payment example](examples/payment-handoff) contains its scripts, walkthroughs,
and tests. [scripts/](scripts) contains the Hub checks and operator commands.
Older `scripts/rfc0002*` launch paths forward to their new homes.

AgentCAD was extracted from [Thoughtbox](https://github.com/Kastalien-Research/thoughtbox/tree/85a623048c4286ce2eed5d6fe9208e6426425ca5).
