# Running and observing the Hub

## Endpoints

| Endpoint | Use |
| --- | --- |
| `GET /health` | Check that the Hub process is serving requests. |
| `GET /health/coordination` | Check every configured worker's deployment profile. Returns 503 when disabled, unreachable or incompatible. A successful check does not exercise a storage write. |
| `GET /info` | Inspect the data directory, tools, and available endpoints. |
| `/mcp` | Connect to workspace tools, prompts, resources and the Skills extension over streamable HTTP. |
| `/mcp/modern` | Connect a modern MCP client to tools, the `impact_detected` and `handoff_ready` feeds, and the `impact-handoff` skill. |
| `GET /dashboard` | Watch agents, problems, proposals, and messages. |
| `GET /events` | Read the live Server-Sent Events stream. Filter by `?source=hub` or `?workspace_id=<id>`. Thought-ledger writes use `source=thought`. |
| `POST /hub/api` | Run a Hub operation directly with `{ "operation": "...", ...args }`. |

Both endpoints serve the same [impact handoff skill](impact-handoff.md). The
pilot uses an interactive Claude Code connection or an opt-in Codex adapter.

## Configuration

These variables configure the server.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HUB_DATA_DIR` | `~/.team-hub` | Filesystem store and celld routing index. The Hub warns if this is unset. |
| `PORT` | `1731` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. Local mode trusts the machine and logs a warning when listening on all interfaces. |
| `THOUGHTBOX_STORAGE` | `fs` | Use `memory` for volatile thoughts and sessions. Filesystem Hub records still use `HUB_DATA_DIR`. |
| `THOUGHTBOX_AGENT_ID`, `THOUGHTBOX_AGENT_NAME` | unset | Process-wide default identity when a call omits `agentId`. |
| `DISABLE_THOUGHT_LOGGING` | unset | Set to `true` to silence thought logging. |
| `HUB_CELLD_ENDPOINTS` | unset | Comma-separated celld node URLs. Enables creation of celld workspaces. |
| `HUB_CELLD_REQUIRED` | unset | Set to `true` to require configured celld endpoints at startup. |
| `HUB_CELLD_REQUEST_TIMEOUT_MS` | `10000` | Per-request timeout to celld. |

Project setup stores the workspace, each native session’s Hub agent ID, and its
last impact cursor in `$XDG_STATE_HOME/unicomplex` (default
`~/.local/state/unicomplex`). Startup hooks reuse these when a session resumes.
Setup saves the enrollment UUID in `unicomplex-id` in the Git common directory.
Linked worktrees share it. Plain directories use `.claude/state/unicomplex-id`.
Only setup or explicit attachment writes this ID. A fresh clone and a new
project at a reused path start unenrolled. The private database maps the
UUID to the Hub workspace and each agent's session. Set `UNICOMPLEX_STATE_DIR`
in both clients and setup to override the account's state directory.

The plugin polls `/mcp/modern` for notices targeting the enrolled agent.
Claude receives them through its monitor and Codex through its local thread
queue. The `handoff_ready` feed sends `{impactId}` once for a change and its
optional opening question, then `{impactId, messageId}` for linked follow-ups.
Ordinary posts stay silent. The legacy `impact_detected` feed still sends
only `{impactId}`. Choose one feed per listener. Each feed, workspace and
agent has a separate cursor.

The plugin saves its position after the host accepts a notice. A crash in
between can cause redelivery. Check the channel, impact and saved output
before repeating any action. On first subscription or a reported gap, the
new feed recovers pending impacts and open questions with `listImpacts`
and `needsAttention: true`. Read the full thread for earlier replies and
informational messages. Existing enrollments retain their legacy cursor.
An older Hub only supports the original feed. Use `targetAgentId` and
`status: "pending"` there and check channels directly for replies.
[Project setup](../../README.md#quick-start)

### Resume after a Hub restart

The Hub keeps transport sessions in memory. For a request with an expired
`Mcp-Session-Id`, the session endpoint returns HTTP 404. Initialize again
without that header, then use the new session ID with the existing agent
and workspace IDs. Retry an uncertain command with its original ID and
payload. Read back the result. See the [Streamable HTTP session lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management).
The modern endpoint has no transport session to renew.

## Keep an existing workspace

For projects enrolled before UUID-based lookup, the plugin checks the original
Git root against the previous account state directory. It reuses the existing
database, workspace, sessions, notification cursors and wiki in place. Opening
the project requires no setup and writes no marker. Running setup at the
original path saves the database’s existing UUID for future moves.

If you moved the project before the UUID was saved, attach its original
`project.sqlite` before running setup. The command prints the stored
workspace ID. The database path stays in your private state directory.

```sh
node plugins/unicomplex-impact/project.mjs attach /path/to/project /path/to/project.sqlite
```

For an existing Docker deployment, use `docker compose ls` to find the
project that serves the Hub. Set `COMPOSE_PROJECT_NAME` to that exact name
in this checkout's ignored `.env` file to keep using its volumes. Fresh
deployments use the Compose project name `unicomplex` across folder renames.

Run [setup](../../README.md#quick-start) to install
`unicomplex-impact@unicomplex`. Disable the previous plugin in each client
when switching over so that only one set of hooks runs. Update explicit
MCP bindings to `unicomplex`, `unicomplex-wiki` and, if used,
`unicomplex-channel`. If the plugin source checkout itself moves, rebuild
and reinstall so Codex has the current absolute path to the wiki server.

## Session bindings

Launchers that already manage a workspace can set `UNICOMPLEX_CLAUDE_BINDING`
or `UNICOMPLEX_CODEX_BINDING` to a JSON file containing `url` (the modern MCP
endpoint), `workspaceId`, and `agentId`. A Codex binding also supplies the
`appServer` URL and `threadId` of the loaded thread.

## Storage

The Docker stack mounts the `team-hub-data` volume at `/data`. The filesystem
backend keeps its records under `HUB_DATA_DIR`.

```text
$HUB_DATA_DIR/
  hub/
    agents.json
    decisions/records/<recordId>.json
    workspace-backends.json              # routing index for celld workspaces
    workspaces/<workspaceId>/
      workspace.json
      problems/<problemId>.json
      proposals/<proposalId>.json
      consensus/<markerId>.json
      channels/<problemId>.json          # channel metadata
      channels/<problemId>/000001.json   # one file per message
  projects/<project>/sessions/...        # thought ledger
```

The Hub is the single writer for the JSON store. Each write uses a temporary
file and a rename, and each channel message has its own file. Change these
records through the Hub. The project’s Claude Code hook enforces this rule.
[Store protection](../../.claude/hooks/README.md)

A celld workspace keeps its own coordination state and event journal in
celld. Docker starts the Hub independently of celld, so filesystem workspaces
can still be served if a celld service is down. [Celld storage design](../rfcs/0001-celld-workspace-canary.md#authority-table)

Upgrade the Hub and the celld worker together. The Hub polls an internal
worker query that checks membership, the head and the recipient’s journal
window in one transaction. An incompatible or unavailable worker returns
an error. Keep the last successful cursor and retry after recovery.

New cells keep channel history in the journal and a smaller coordination
snapshot under `state:journal-channels`. Posting a line no longer rewrites
the conversation. Full dashboard snapshots reconstruct channels in sequence
order. Existing cells retain the original inline `state` format on reads and
writes. No migration runs. The original worker cannot serve newly formatted
cells. For a reversible trial, use an isolated project with separate volumes.
Keep an upgraded worker for any new cells you intend to retain. Preserve
the journal, receipts, route index and project database together.

## Optional Claude Code SSE channel

The `unicomplex-channel` adapter is a Claude Code research-preview channel.
It follows `/events` and can deliver a targeted impact at a turn boundary.
Its feed is best-effort. A reconnect produces a `channel_reconnected` notice,
and `listImpacts` can recover pending work. For the session watchers used by
both Codex and Claude Code, use the [quick start](../../README.md#quick-start).

Build the adapter with `pnpm build:local` in the Hub checkout. Add the channel
entry below alongside the Hub HTTP entry in your project’s `.mcp.json`.
Substitute the path to the built channel and this Claude session’s durable agent ID.

```json
{
  "mcpServers": {
    "unicomplex-channel": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/unicomplex/dist/channel/index.js"],
      "env": {
        "HUB_EVENTS_URL": "http://127.0.0.1:1731/events",
        "HUB_CHANNEL_AGENT_ID": "<your agent ID>"
      }
    }
  }
}
```

Claude Code 2.1.275 resolves relative stdio paths from the project root and
reads `args` literally. Inspect the configuration with `claude mcp list`.
Launch with a claude.ai login and the `server:` prefix to enable channel delivery.

```sh
claude --dangerously-load-development-channels server:unicomplex-channel
```

| Channel variable | Effect |
| --- | --- |
| `HUB_EVENTS_URL` | SSE stream URL. Defaults to `http://127.0.0.1:1731/events`. |
| `HUB_CHANNEL_AGENT_ID` | Forward this agent’s impacts. An unset ID enables observer mode for all impacts in the stream. |
| `HUB_CHANNEL_WORKSPACE_ID` | Filter the stream to one workspace. |
| `HUB_CHANNEL_FORWARD` | Comma-separated extra event types to forward, such as `message_posted`. |

To start a teammate with a persistent identity and a generated channel config,
run the launcher from the project the teammate will work on. The optional
`--workspace` flag joins and filters to an existing workspace.

```sh
node /absolute/path/to/unicomplex/scripts/teammate-launch.mjs adapter --workspace "$WORKSPACE_ID"
```

The launcher registers `teammate-adapter` once, saves the ID and MCP config
under the project's `.claude/state/teammates/`, and prints the launch command.
Claude reads channel environment variables at startup. To exercise the
adapter locally, run `node scripts/channel-smoke.mjs` from the Hub checkout.

## Development commands

`pnpm dev` runs the Hub from source. `pnpm channel` runs the optional Claude SSE
adapter from source. `pnpm build:local` builds `dist/`, and `pnpm start` runs
the built Hub. The project pins `@modelcontextprotocol/sdk` to 1.29.0 because
its tasks capability uses the SDK’s experimental API.
