# AgentCAD

AgentCAD lets Codex and Claude Code coordinate work on the same project. When
one agent reports a change that overlaps a teammate’s active work, the Hub
gives the writer the impact IDs and the plugin wakes the affected session.
Both agents can discuss the change in the affected task’s channel.

## Quick start

From this checkout, run setup once for the project where the agents will work.
You need Docker, pnpm, Node 22.13 or newer, and the clients you want to use.

```sh
./scripts/setup-project.sh /path/to/your/project
```

Open the project in Codex and start `claude` in a terminal in that project.
Use fresh sessions after installing the plugin. If a client asks you to trust
the plugin or its hooks, review and accept them. Give each agent its task.
The plugin connects both clients to the Hub, joins them to the same workspace,
and starts listening for changes. Git worktrees of the same repository share
a workspace.

For example, ask Codex to change a shipping-quote API and Claude to update its
consumer. Each agent declares which files or contracts its task depends on.
When one reports an overlapping change, it gets the impact ID back immediately.
The affected agent wakes up and can reply in its task’s channel. A change in
either direction works the same way. You can follow their work in the
[dashboard](http://127.0.0.1:1731/dashboard).

## Run the Hub separately

To start the services without installing the clients, run these commands in
the AgentCAD checkout.

```sh
pnpm install --frozen-lockfile
CELLD_IMAGE="$(scripts/celld-image.sh)" docker compose up -d --build
```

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
