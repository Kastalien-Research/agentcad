# Codex and SandVault on macOS

For automatic Unicomplex delegation, use the
[SandVault supervisor](sandvault-workers.md). It starts full guest clients
with workspace bindings, wiki hooks, recovery and Git review. This page
covers manual commands and independently enrolled clients on a trusted-local
Hub. The protected Hub rejects direct, unauthenticated guest connections.

You can stay signed in to Codex as yourself and run a project command as a
different Mac user. For example, if `pnpm test` starts a script that tries to
read a private file in your home directory, SandVault runs that script as the
guest. The guest can read and edit its copy of Unicomplex. macOS denies it access
to your personal copy. Everyone working in this guest account shares one
project clone. Running tests this way needs no guest Codex login.
[SandVault security model](https://github.com/webcoyote/sandvault#security-model)

Codex already has a built-in sandbox. It can run a command as your Mac user
and ask macOS to restrict what that command may read, write or reach over the
network. SandVault adds a separate Mac user with its own home and filesystem
permissions, and applies its own sandbox rules. The Codex project file enables
the existing Unicomplex impact plugin in a trusted checkout. The command you use
to launch the process determines which Mac account runs it.
[Codex sandbox](https://openai.com/index/inside-the-codex-sandbox/) ·
[Project configuration](../../.codex/config.toml) · [Codex project plugins](https://developers.openai.com/plugins/build/plugins)

## Prepare the shared clone

If this Mac already has the default SandVault profile and its `unicomplex` clone,
skip to the next section. On a new Mac, run these commands under your normal
account. The first build needs administrator approval to create the limited
account. The clone command opens a guest shell when it finishes.

```sh
brew install sandvault
env -u SANDVAULT_ARGS sv --profile default build
env -u SANDVAULT_ARGS sv-clone --profile default https://github.com/Kastalien-Research/unicomplex.git -- shell
```

Type `exit` in that guest shell to return to your host terminal.
The host checkout and guest clone have separate Git state. Uncommitted host
edits stay in the host checkout. SandVault 1.48 supports the commands here.
Clearing `SANDVAULT_ARGS` keeps inherited options such as `--no-sandbox` or a
browser bridge out of these launches. [SandVault commands](https://github.com/webcoyote/sandvault#advanced-commands)

## Run a project command from your existing Codex session

Use the host terminal or Codex shell tool to invoke a command in the guest
clone. For example, this runs Git as the guest and reports the guest branch.
A build or test can use the same entry point. It uses your existing Codex
session for the conversation and needs no guest Codex login.

```sh
vault_clone="/Users/Shared/sv-$(id -un)/repos/unicomplex"
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- git status --short --branch
```

Run dependency installation, builds and tests against the same guest copy.
Use a guest shell for edits you want those tests to see. A direct edit with
the host Codex file tool still targets the host checkout. Keep Docker and
Hub startup on the host. [Starting the Hub](../../README.md#run-the-hub-separately)

## Run an entire Codex session inside SandVault

Choose this when Codex itself, including its hooks, should run under the guest
account. From the host, check the guest CLI version and start it in the clone.
The first command allows SandVault to install Codex if needed.

```sh
vault_clone="/Users/Shared/sv-$(id -un)/repos/unicomplex"
env -u SANDVAULT_ARGS sv --profile default codex "$vault_clone" -- --version
env -u SANDVAULT_ARGS sv --profile default --no-build codex "$vault_clone"
```

SandVault's Codex launcher disables the client's inner sandbox and approval
prompts. The macOS account and sandbox profile constrain the whole process.
Launching Codex directly in the host checkout uses the host's settings.

This guest client has its own login. To authorize it with your existing
ChatGPT account, run the device flow once from the host, complete it in your
browser, and check the status. Agents using this guest account share its
authorization. [Codex headless authentication](https://developers.openai.com/codex/auth#login-on-headless-devices)

```sh
env -u SANDVAULT_ARGS sv --profile default --no-build codex "$vault_clone" -- login --device-auth
env -u SANDVAULT_ARGS sv --profile default --no-build codex "$vault_clone" -- login status
```

For automatic Unicomplex handoffs, first start the celld-backed Hub on the host.
Open the guest shell from the host with
`env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone"`.
Run the following inside it. This requires Node with built-in SQLite and Zstandard support
(tested with 22.21.1) and a Codex CLI with the `queue` subcommand for wakeups.

```sh
curl --fail --silent --show-error http://127.0.0.1:1731/health
codex help queue
codex plugin marketplace add "$PWD"
codex plugin add unicomplex-impact@unicomplex
node plugins/unicomplex-impact/project.mjs enable "$PWD" "$(command -v codex)"
```

If `codex help queue` reports an unknown subcommand, the guest can still
use the Hub manually. For wakeups, select a queue-capable CLI for both
launch and enrollment. SandVault's wrapper also checks `~/.local/bin/codex`
in the guest home. On a Mac with the ChatGPT app installed, one option is to
run these commands in the guest shell **when that path is unused**, then
repeat the enrollment commands above.

```sh
app_cli=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
"$app_cli" help queue && mkdir -p "$HOME/.local/bin" && ln -s "$app_cli" "$HOME/.local/bin/codex"
codex help queue
```

Start a fresh guest session, trust the reviewed
checkout and plugin hooks when prompted, and check that the startup context
contains a workspace ID. The plugin stores enrollment in guest-local SQLite
keyed by the Git common directory. Guest sessions in the same clone or its
worktrees share that enrollment. Host enrollment applies to the host copy.

## Check the boundary

From your normal account, set the path to the guest clone and run two small
commands. The expected user is `sandvault-<your username>` and the expected
directory is the guest clone.

```sh
vault_clone="/Users/Shared/sv-$(id -un)/repos/unicomplex"
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- id -un
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- pwd -P
```

From your **host checkout under your home directory**, compare access to the
same tracked filename. The guest should read its copy. Testing the absolute
host path should exit with status 1. These commands check permissions without
printing file contents.

```sh
host_readme="$(pwd -P)/README.md"
test -r "$host_readme"
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- test -r README.md
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- test -r "$host_readme"
```

## What the team shares

| Resource | Behavior in the default profile |
| --- | --- |
| Host home and credentials | The guest runs under a different macOS user and the SandVault filesystem policy restricts other users' homes. Keep host credential files, private keys and the Docker control socket outside shared directories. |
| Guest clone and guest home | Sessions in this profile can change the same files and use credentials granted to the guest. Separate Git worktrees can reduce edit collisions while retaining the same account permissions. |
| Network and Hub | The guest can use the network, including the host Hub at `127.0.0.1:1731`. Hub operations can change server-owned state. Workspace and agent IDs coordinate work. The server trusts local callers and Compose publishes port 1731 on host interfaces. |
| Host-side Codex | The host app and its tools retain their own permissions. Only processes launched through SandVault receive the guest boundary. |

The guest runs native macOS tools and shares the host kernel. This avoids a
second OS image and lets local clients talk to the same Hub. It leaves network
egress available and gives each session access to the other sessions' guest
files. A distinct SandVault profile adds a separate account, login and clone
when sessions need different trust levels. [SandVault profiles](https://github.com/webcoyote/sandvault#profiles) · [Hub identity](hub.md)

## Bring committed changes back

Keep GitHub publishing credentials on the host. After committing work to a
feature branch in the guest, run this from a trusted host checkout with an
up-to-date `origin/main`. Git inside SandVault writes a bundle to stdout. The
host shell captures it in a private temporary directory. Host Git reads the
bundle for review.

```sh
review_dir="$(mktemp -d)"
env -u SANDVAULT_ARGS sv --profile default --no-build shell "$vault_clone" -- git bundle create - origin/main..HEAD > "$review_dir/work.bundle"
git bundle verify "$review_dir/work.bundle"
git fetch "$review_dir/work.bundle" HEAD
git diff --no-ext-diff --no-textconv origin/main...FETCH_HEAD
```

After reviewing the diff, create a host feature branch at `FETCH_HEAD` and
push it for a pull request. Keeping host Git in the trusted checkout prevents
it from loading guest-controlled repository configuration.
[SandVault Git handoff](https://github.com/webcoyote/sandvault#advanced-commands)
