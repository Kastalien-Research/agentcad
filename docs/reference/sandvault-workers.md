# Managed SandVault workers

Unicomplex runs the supervisor as the logged-in Mac user. Its default delegation
tool launches a full Claude Code or Codex process under the default SandVault
account. A failed check stops that launch. Only the supervisor has the general
Hub key and the authority to review and publish work.

## Prepare the Mac

This draft requires an operator-supplied verification policy and an
independent SandVault review profile for new managed setup. Follow the
[deployment and recovery guide](enforcement.md#managed-installations)
before setup. Existing active projects keep their current routing.

Use a trusted, host-owned Unicomplex checkout with pnpm, Docker, Git, Node
22.13 or newer, and at least one host client. The managed adapter currently
targets Apple Silicon Homebrew paths. Install SandVault and build its default
profile if needed.

```sh
brew install sandvault
env -u SANDVAULT_ARGS sv --profile default build
env -u SANDVAULT_ARGS sv --profile default --no-build shell "/Users/Shared/sv-$(id -un)"
```

In that guest shell, check the clients you intend to use. Sign in as the guest
using the client's own login flow. Keep host credentials, Docker access and
GitHub publishing on the host.

```sh
/opt/homebrew/bin/node --version
/opt/homebrew/bin/codex login status
"$HOME/.local/bin/claude" auth status
exit
```

The guest needs Git, Node and the selected native client. The live tests
used SandVault 1.48.0, Claude Code 2.1.346 and Codex CLI 0.180.0. No guest copy of
the Hub, project SQLite database, plugin installation or GitHub token is
required. The launcher sends a bundled MCP and hook adapter and the committed
Git history reachable from the selected checkout's HEAD. Check that this
history is appropriate for the guest. Local changes, untracked dependencies,
environment files outside Git and ignored host wiki files stay on the host.
Workers may need to install dependencies inside the guest. Private package
access, submodule contents and Git LFS objects require separate provisioning.

## Start a supervisor

Finish active sessions before switching the standing Hub. Setup rebuilds that
stack with authentication. If your Compose project predates the rename,
[keep its existing name and volumes](server.md#keep-an-existing-workspace).
Run these commands from the host Unicomplex checkout and select an existing
Git project root with a commit.

```sh
./scripts/setup-project.sh --sandvault /path/to/project
pnpm supervisor doctor /path/to/project
pnpm supervisor codex /path/to/project --request /private/path/to/request
```

Use `pnpm supervisor claude /path/to/project` for Claude Code instead.
To select a specific host Codex installation, export `CODEX_BIN` before
setup and launch. Otherwise both commands look for `codex` on `PATH` first,
then in the ChatGPT application bundle. Codex notification hooks use the
same executable as the supervisor. Guest clients use their own binaries.

On macOS the setup script selects SandVault by default. Review the installed
host plugin and its [decision hooks](decision-wiki.md#client-check) in the host
client. Keep one supervisor open per enrollment. A supervisor retains its own
workspace identity across restarts. The native Codex subagent switch is off
and Claude's Agent tool is disallowed in these launches. The supervisor
program is trusted. Its model receives only coordination tools. On a managed
enrollment, host hooks refuse direct work from both ordinary sessions and
the orchestrator. Programs outside these clients still have the user's
privileges.

Ask the supervisor to delegate, for example, “Have Claude review the API
and Codex update its unit tests. Show me both results before publishing.”
Each delegated assignment goes through SandVault. The supervisor keeps
planning, authorization, integration and publication on the host.

For an existing trusted host MCP client, configure a **stdio** server with
the absolute Node executable and arguments
`["/absolute/path/to/unicomplex/scripts/supervisor.mjs", "serve", "/path/to/project"]`.
The standalone server offers the worker tools. The wrappers additionally
configure the authenticated Hub and native delegation settings. Never expose
the supervisor server over HTTP or install it inside the guest.

## Worker operations

| Tool | What happens |
| --- | --- |
| `launch_worker` | Pin host HEAD, verify the guest identity and login, prepare a worktree, join the enrolled workspace, claim a problem and declare a leased intent. Returns a worker ID immediately. |
| `worker_status` | Inspect the guest account, workspace, branch, session, errors, pending impacts and final answer. Wait up to 30 seconds for a running turn by default. Omit the ID to list all workers after the first completion. Set `waitSeconds` to 0 for an immediate snapshot or up to 45 to wait longer. |
| `worker_activity` | See observed guest activity, available host counters and incomplete runs. |
| `resume_worker` | Send a follow-up to the same native session and worktree. Retry failed preparation with the same worker ID. |
| `stop_worker` | Cancel the current turn and pause automatic wakeups. Preserve files and identity for review or recovery. |
| `review_worker` | Commit eligible guest files and inspect a verified bundle and patch in a private bare repository on the host. |
| `finish_worker` | Verify the reviewed HEAD, clean checkout, saved wiki coverage and empty pending inbox. Resolve only that worker's problem and read it back. |

For one unattended assignment, pipe JSON to the launcher. Use paths relative
to the repository, without globs, absolute roots or leading `./`. Choose
`claude` or `codex`. Include an existing claimable `problemId` to reuse it.
Otherwise the worker creates its own problem. An empty write list is useful
for an inspection.

```sh
node scripts/teammate-launch.mjs /path/to/project <<'JSON'
{
  "client": "codex",
  "title": "Review the checkout handler",
  "task": "Read src/checkout and identify missing error handling. Leave files unchanged.",
  "readScopes": ["src/checkout"],
  "writeScopes": [],
  "contractRefs": ["decision-wiki:checkout"]
}
JSON
```

`pnpm supervisor run /path/to/project` accepts the same input. These commands
wait for one run and exit. Use the long-lived supervisor for automatic
wakeups and follow-ups. The older manual teammate launcher requires the
explicit `--host-only` flag and an unprotected, trusted-local Hub.

## What crosses accounts

- The host strips inherited launch flags and environment credentials. It
  checks the guest username, profile, workspace, canonical worktree, branch,
  and commit. The first assignment uses a Git bundle. Later worktrees reuse
  the guest object store when it has the pinned commit. The launcher leaves
  manually managed clones alone.
- The guest runs its native binary via `sv shell`. Startup rejects a disabled
  SandVault profile and verifies macOS denies the guest access to the host
  home and `/Volumes`. Codex uses its [app server over stdio](https://learn.chatgpt.com/docs/app-server#command-execution)
  with `externalSandbox` on each turn. SandVault supplies the macOS sandbox.
  A second macOS sandbox inside it can prevent even `git show` from running.
  The adapter checks the account with a real command before starting a turn.
- The supervisor supplies a single guest MCP adapter. Codex inspects the
  effective hook commands, event names, matchers, timeout, delivery limit
  and MCP configuration before work starts. Only the reviewed hook hashes
  are trusted for that invocation. Unexpected hooks or servers stop the
  launch. No trust settings are saved. Claude uses explicit session
  settings, a restricted tool list and strict MCP configuration.
- The guest can check its inbox, read an impact and its originating change,
  reply in the affected channel, acknowledge after discussion, report its
  changes and consult wiki modules. An ephemeral guest socket relays these
  requests through the process pipe. The host fixes the identity, assignment
  and destination. The guest never gets general Code Mode or supervisor tools.
- The host serves the current wiki, including ignored project-local decisions.
  Only guest-resolved paths and hook delivery metadata enter the host gate.
  The normal per-session [decision delivery rules](decision-wiki.md) apply.
  After a gated edit an authorized supervisor can record the required decision
  with the installed wiki tools. The guest cannot append to the host ledger.
  Project memory grants stay local to the account that received them.
- Workers in the same profile share one macOS user. Their worktrees separate
  Git changes, but the workers can see each other's guest files and sign-ins.
  Use this for cooperative workers. Scopes govern supported edit hooks and
  returned changes. They do not confine arbitrary shell programs, network
  access or every file the guest can read. Treat all guest output as untrusted.

## Review and recovery

The host records worker state under the private enrollment directory in
`workers/`. The guest checkout is in
`/Users/Shared/sv-<user>/unicomplex/<project-id>/trees/<worker-id>`.
Guest worktrees and review artifacts remain available after completion.
No automatic merge, push, worktree deletion or publication takes place.

Review rejects dirty handoffs, paths outside the assignment, files without
a released edit hook and missing wiki receipts. It verifies a linear history
based on the pinned commit. Inspect the complete patch when the displayed
diff is truncated. Review the patch as data before applying it on a trusted
feature branch. If HEAD or files change after review, review again. A new
supervisor decision may be needed for gated modules.

After a correction, the supervisor returns the complete change against
the original base. Only the assigned private guest branch can replace
its own snapshot. The guest keeps each previous version under
`refs/unicomplex/attempts/<worker-id>/<commit>`. These refs help with
recovery. The host still checks the returned bundle and obtains fresh
evidence for every attempt. A single prior snapshot from an older
version can be retained when the host recorded its exact commit.
The native PreToolUse hook refuses commands that would change the assigned
branch. Git hooks in the private guest repository also reject direct
commits, ordinary scripts using `--no-verify` and unmatched ref updates.
They leave other repositories alone. A guest can change its own Git
configuration, so no guest hook or ref establishes approval.

If the worker already committed, the supervisor checks committed, staged
and outstanding paths against the edit receipts and assignment. It retains
the original history under `refs/unicomplex/recovered/<worker-id>/<commit>`
and any distinct staged tree under `refs/unicomplex/index/<worker-id>/<tree>`.
The collected snapshot has the original assignment base as its only
parent. Merges, unrelated history, missing edit receipts and out-of-scope
changes stop collection without discarding the work.

An open supervisor checks the durable pending inbox on startup and while a
worker is idle. A blocking impact arriving mid-turn holds the next covered mutation. The
same native session can read the evidence, reply and acknowledge. The
sender clears the hold after reviewing the response. See the
[enforcement guide](enforcement.md) for host verification and readback.
On Hubs that track directed questions, each answer links to a question
the worker read. A new question can wake that worker again even after
the original impact has been acknowledged.
An unanswered notification is surfaced for attention instead of repeatedly
spending model turns. Each turn has a one-hour deadline. Intents last 24
hours and renew at the next run near expiry. After a crash, inspect an
interrupted worker and resume it explicitly. Keep the native client's
session history and original host worktree available.

Run `pnpm supervisor status /path/to/project` while the supervisor is open
or after it exits. Guest counts use client events from completed runs. The
host plugin aggregates counts for this checkout without recording prompts or
tool results in those counters. Codex reports model requests and Bash or
patch attempts. Claude uses tool batches and stops to estimate host turns.
Missing hooks, interrupted runs and clients launched elsewhere leave gaps.
These counts describe managed work and cannot establish a machine-wide share.

## Operate the Hub

The overlay publishes the Hub on loopback, keeps the Docker volumes and
requires a private host key on every transport except the health check.
The default key is `hub-token` in the host's Unicomplex state directory.
Keep it outside the project, Docker build context and shared directories.
The launcher requires a host-owned private file and rejects links.
Run `pnpm supervisor setup /path/to/project` to rebuild the protected stack
after installing dependencies and building the wiki. Running the standalone
Compose file by itself removes the overlay. Managed launches reject an
unprotected Hub.

For the dashboard, run `pnpm supervisor dashboard /path/to/project`.
Open the displayed URL and sign in as `viewer` with the temporary password.
It permits dashboard reads for eight hours or until a Hub restart. It cannot
call MCP, submit Hub commands or issue other credentials. Existing raw HTTP,
SSE and manual client configurations need authentication after switching.
Use the supervisor wrapper to supply host credentials.

## Verification

`pnpm test:workers` runs offline checks with temporary Git and loopback
fixtures. `pnpm test:workers:live` uses Docker, SandVault and **both signed-in
clients**. It spends real model usage. It creates an isolated stack and
project, runs both workers concurrently and checks held writes and a deletion
against the files on disk. Each worker runs a guest test process. The test
checks its saved result and the worker's change report in the Hub. It then
disconnects the supervisor, creates an impact, restarts and verifies the
saved replies, acknowledgments, commits and unchanged host tree. Each private checkout contains only part of the request. The driver
checks that neither can be ranked or completed and that no acceptance
was saved. It requires the separate review profile and removes its own
Docker volumes on exit.
