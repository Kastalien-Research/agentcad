# What can authorize a result

**Deployment blocker. Ordinary host sessions share the verifier's account.**
A program running as that account can read the private key indirectly
and sign its own approval. The cell checks a signature, but that signature
cannot establish who ran the review while the key is accessible to the
implementer. Treat these deployments as unverified. A trusted service in
a separate security boundary must own the signing key, obtain its own
measurements and run the opposite-family reviewer before signing.

A problem stays open unless the deployed workspace verifies the host signature
over the exact output, reviewer, evidence, workspace, owner, generation and
team run. The owner must hold a current intent and have no pending blocking
impacts. Another member cannot close the problem. The filesystem backend
cannot issue verified terminal results. It still reads previously saved
terminal problems.

## Installation and upgrade

Run `./scripts/setup-project.sh /absolute/path/to/project` from a trusted
checkout when a deployment change is authorized. This **rebuilds the Hub**.
Keep the original state directory, project marker and endpoint. Setup
creates the verification key outside the worktree, mounts the public half
for the cell deployer and installs Git pre-commit and pre-push checks.
Use `--host-only` only for a host-only deployment. Do not replace a protected
Hub or reassign an existing workspace.

If an existing project has no review key, the client reports the missing
setup at startup. Discussion remains available. A bare success claim cannot
substitute for a key. Check that the project ID and endpoint are unchanged
after setup. Existing hooks and custom Git hook paths are preserved. An
operator using a shared hook path must chain the checks in
`scripts/enforcement/install-git.mjs` for that project before use.

Manual commits and pushes from a direct macOS login shell in Terminal,
iTerm or the VS Code integrated terminal have a separate path. The Git hook
checks process ancestry through the shell and terminal to launchd. An agent
or interpreter in the chain, a missing terminal, or unavailable process data
requires a signed permit. Manual Git never resolves a task. The VS Code
positive case needs a person at the keyboard. The VS Code Source Control
button does not have a login shell and is unsupported. Check the terminal
route before installing these checks in a working project.
The installer follows the
standard Homebrew Node link only into the pinned formula's Cellar directory.
If Node or the trusted checker moves, run
`node scripts/enforcement/install-git.mjs --refresh /absolute/path/to/project`
from a trusted checkout. This replaces only recognized generated hooks.

The Claude marketplace can run code directly from its source directory.
Keep development in a separate Git worktree. The pre-0.6 commands retain
their original arguments in an open client. The new code identifies those
sessions through the enrollment. Reload both clients to pick up newly
registered events. Verify the active callbacks with `scripts/check-wiki.mjs`
and review their hashes in the client.

## Ordinary host sessions

1. Claim the assignment and declare a scoped work intent. Preserve the
   actual request in the problem description. Stage the intended files.
2. Exercise the actual tracked program in Bash. For example, run
   `UC_DIRECT_USE=1 node app.cjs`. The PostToolUse hook attaches the result
   to the session and staged tree. It records the program source and stdout
   privately and sends them to the other signed-in CLI for review. Keep
   secrets out of both. For exact trailing whitespace also run
   `UC_DIRECT_USE=1 node /absolute/path/to/plugins/unicomplex-impact/exercise.mjs node app.cjs`.
   That launcher captures the process output before the client renders it.
3. Run a separate `git commit -m 'message'`. The host checks the staged
   paths, obtains the opposite-family adversarial review, then rechecks the
   current assignment, tree and pending impacts. A missing observation,
   citation mismatch, incomplete review or refusal keeps the commit held.
   Git consumes a signed one-use permit for that index and parent. Its
   short local validity allows a network-restricted Git process to verify
   the permit offline. Publication checks also bind push to the reviewed
   HEAD and matching branch. An unrelated, untracked draft stays outside
   the commit. A changed tree requires fresh use and review.
4. Stop checks the resulting revision and reads back the signed Hub result.
   It allows a question or an unfinished turn to end with work still open.
   A read-only assignment whose output is the application's response can
   use `UC_DIRECT_USE=report node app.cjs` and stop. That review covers the
   response only. It gives no permission to publish code.

The built-in direct-use observer supports a tracked executable or a tracked
Node, Ruby or Python entry point. GUI, external-service and arbitrary prose
outputs without a supported observation remain unverified. A scripted test
or an agent statement cannot supply an approval.

## Managed sessions

The supervisor takes `--request /private/path` after the project directory.
Each exact file requirement occupies one line such as
`Write notes/label.txt exactly "Delivered\\n"`. Keep the request file outside
the checkout, owned by the operator with mode 0600. The host measures the
reviewed Git object and calls the opposite native reviewer automatically.
Both reviewer criteria must be strong and cite the packet. The cell checks
the signed update independently. A worker resolution is separate from a
product acceptance.

## Blocking handoffs

The notification cursor advances after successful handoff. A delivery error
leaves it in place, posts a sender-visible warning and retries. The next
covered mutating tool also checks the durable inbox. A recipient reads the
change, replies in the affected channel and responds with `accepted` or
`not_applicable`. The impact stays pending while the recipient waits.
Only the sender can normally clear it with `acknowledgeImpact`, disposition
`cleared` and a note. Re-read the impact on a clearance notification.

If a sender is unavailable, the project owner can inspect the response with
`node scripts/enforcement/clear-abandoned.mjs /path/to/project IMPACT_ID`
in a local macOS terminal. The recovery path requires an explanation,
explicit confirmation and device-owner authentication. The approval covers
that impact and recorded response only. A recipient must respond first.
It cannot approve a result.
Interactive owner authentication still needs a live operator trial.

## Trust boundary and verification

Sandboxed workers receive neither signing keys nor a host credential.
Native hooks protect literal accesses to the verifier, enrollment and
client settings. A process with unrestricted host-account access remains
trusted. The shell hook checks directly named scripts for literal publication
commands and attempts to disable hooks. An indirect script can still invoke
Git with `--no-verify`, automate another application or use a remote API.
This leaves local publication outside those checks open. A five-second
permit bounds the interval between
the host's live impact check and Git's offline consumption. A new impact
in that interval may miss the commit check. The Hub independently checks
pending impacts when processing a terminal command. Those checks cannot
establish the authenticity of review with a compromised signing key.

The project Git relocation exercise changes a shared hooks path only in
its temporary clone. Run it from the operator's terminal. The client guard
refuses scripts that explicitly change that setting. Ordinary project test
drivers and plain Git publication use the installed Git checks.

Run one disposable Docker stack at a time after `pnpm build:wiki`. Retain
the redacted session IDs, actual hook results, Hub events and file readbacks
in a private evidence directory. Protect the directory from other users.

| Command | Observe |
| --- | --- |
| `node scripts/enforcement/live-impact.mjs` | Both native senders and recipients, saved cursor on queue failure, sender warning, retry, two denied edits, sender clearance and corrected disk contents |
| `node scripts/enforcement/live-upgrade.mjs` | One open Claude process across an upgrade, enrollment identity, normal edits, refused hook edits and private reads |
| `node scripts/enforcement/live-ordinary.mjs` | Git denial, native denial, app bytes, independent review, trailer, commit and signed readback |
| `node scripts/enforcement/live-ordinary.mjs question` | Question returned with a live open assignment |
| `node scripts/enforcement/live-ordinary.mjs report` | Reviewed application response without a commit |
| `node scripts/enforcement/live-ordinary-codex.mjs` | Reciprocal native implementation and review plus conditional push denial |
| `node scripts/enforcement/live-interactive.mjs /trusted/disposable/checkout /private/evidence` | Between-turn Claude monitor notifications, withheld edit, sender clearance and preservation of an existing enrollment |
| `node scripts/enforcement/live-git-relocation.mjs /private/evidence` | Previously generated hooks, missing runtime, moved checker, explicit recovery and preservation of custom hooks |
| `node scripts/enforcement/live-owner.mjs /private/evidence` | Operator-only macOS recovery on a disposable Hub. Add `--negative-only` to exercise only refusals. |
| `node scripts/live-workers.mjs` | Two real guest clients, Decision Wiki holds, deletion, restart, discussion, denied unverified closure |

Policy diagnostics and CI have no signing authority. They cannot substitute
for those observations. The command-position checks use the earlier
core-harness gate at `08d3216`. The reciprocal reviewer restores the
provider routing and citation checks from `748e6c8`. Activation does not
depend on a retry count or an agent declaring its own work reviewed.
