# Running and observing the Hub

## Endpoints

| Endpoint | Use |
| --- | --- |
| `GET /health` | Check that the Hub process is serving requests. |
| `GET /info` | Inspect the data directory, tools, and available endpoints. |
| `/mcp` | Connect to workspace tools, prompts, resources and the Skills extension over streamable HTTP. |
| `/mcp/modern` | Connect a modern MCP client to the tools, the scoped `impact_detected` event and the `impact-handoff` skill. |
| `GET /dashboard` | Watch agents, problems, proposals, and messages. |
| `GET /events` | Read the live Server-Sent Events stream. Filter by `?source=hub` or `?workspace_id=<id>`. Thought-ledger writes use `source=thought`. |
| `POST /hub/api` | Run a Hub operation directly with `{ "operation": "...", ...args }`. |

Both endpoints serve the same [impact handoff skill](impact-handoff.md). The
pilot uses an interactive Claude Code connection or an opt-in Codex adapter.

## Visual workspace

From the Unicomplex checkout, run `pnpm frontend` and open
[http://127.0.0.1:1732/](http://127.0.0.1:1732/). The viewer runs separately
from the Hub. It binds to IPv4 loopback, serves its assets locally and makes
read-only requests to one configured Hub. The [built-in dashboard](http://127.0.0.1:1731/dashboard)
remains available. Stop the viewer with Ctrl+C.

### Live work and replay

With no configuration, the viewer selects the most recently updated reachable
workspace. Choose another from the menu at the top. **Snapshot history** uses
the Hub’s saved members, tasks, channels, proposals and consensus markers. It
refreshes on workspace events, after reconnecting and periodically while
visible. A task’s latest status appears on the Hub lane because the snapshot
doesn’t identify who changed it. Earlier transitions may be missing. The
viewer only remembers live impact notices during an uninterrupted connection.

For exact event order, historical handoffs and replay on a celld workspace,
start the viewer with the workspace ID and **your existing member ID** from
registration or the client’s `whoami` result. The Hub checks membership on
`read_workspace_events`. The viewer never registers, joins or acknowledges
an impact.

```sh
UNICOMPLEX_WORKSPACE_ID='your-workspace-id' \
UNICOMPLEX_AGENT_ID='your-member-id' \
pnpm frontend
```

The server reads journal pages for that workspace only. The browser can
select other workspaces with snapshot access. If history is unavailable or
incomplete the viewer labels the fallback and retries. Treat the viewer like
the Hub on a trusted local machine. Local processes can read workspace
content, including messages, outputs, IDs and any configured journal.

| Viewer variable | Default | Meaning |
| --- | --- | --- |
| `UNICOMPLEX_HUB_URL` | `http://127.0.0.1:1731` | Hub origin without a path or credentials. |
| `UNICOMPLEX_FRONTEND_PORT` | `1732` | Local viewer port. |
| `UNICOMPLEX_WORKSPACE_ID` | unset | Initial workspace and scope for the optional journal. |
| `UNICOMPLEX_AGENT_ID` | unset | Member ID for reading that workspace’s journal. Requires `UNICOMPLEX_WORKSPACE_ID`. |

### Reading the views

- **Map** shows agents with assignments or pending impacts, plus recent
  participants. Switch to **All agents** for the full roster. Drag to pan,
  use the wheel or buttons to zoom, and select the Hub for a summary. A desk
  represents a member. An assignment can outlive an agent session. If the
  Hub only supplies IDs, numbered labels distinguish desks. Select one for
  its full ID.
- **Timeline** groups events into lanes by agent. Arrows trace impacts and
  acknowledgments. Spacing represents event order. Times are local to your
  browser. Select a mark to inspect it.
- **Tasks** groups Hub problems by status. Open one to inspect dependencies,
  work scope, messages and any recorded resolution or output.
- **Activity** filters by event type. **Handoffs** connects a change to the
  matched scope or contract, affected task and acknowledgment. The handoff
  timeline includes posts in that task’s channel while the impact was pending.
  A post alone never counts as acknowledgment. A resolved task can still
  receive a handoff while its declared scope is under lease. Open **Matched
  scope** for the declaration that triggered the match.

Press `/` to search, `?` for help or Space to pause or resume live updates.
With a journal, drag the slider or use the arrow keys to step through events.
Copy the address to bookmark a specific event. Replay runs at one, two or
four events per second. **Go live** catches up with work recorded during a
pause. The viewer shows reported Hub activity. Private reasoning and tool
calls that leave no Hub event are outside its view.

The [payment example](http://127.0.0.1:1732/?workspace=example&event=23)
uses fictional events kept in the browser. Open **Handoffs**, select the
pending impact and inspect the matching contract. Step forward twice to see
the conversation, then once more to see the acknowledgment at event 26.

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

The plugin polls `/mcp/modern` for impacts targeting that agent. Claude receives
them through its monitor and Codex through its local thread queue. Both clients
use `/mcp` for calls to the Hub. To inspect pending work, call `listImpacts`
with the workspace ID, your agent ID as `targetAgentId`, and `status: "pending"`.
[Project setup](../../README.md#quick-start)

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
