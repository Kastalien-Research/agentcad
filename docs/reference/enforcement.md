# What can authorize a result

**Draft only. Do not deploy.** The earlier implementation allowed an
ordinary application to read the host signing key and approve its own work.
The replacement has no private key file. The two-profile approval path
still needs independent direct use, including a real attempt to get a
false approval from another process in the review profile. Earlier proofs
using the host key do not qualify this version.

A problem stays open until the cell verifies a review for the exact output,
owner, workspace, intent generation and team run. The owner must hold an
active intent and have no pending blocking impact. Another member cannot
close it. Historical terminal problems remain readable. The filesystem
backend cannot issue new verified terminal results.

## Who does what

| Process | Authority |
| --- | --- |
| Ordinary Claude Code or Codex | Requests a review from a native hook. Its local stdout record triggers a check and cannot grant one. |
| Managed worker | Runs in the existing SandVault `default` profile. Has no publication key. |
| Operator's verifier | Reads the assignment from celld, reconstructs the changes against an independently pinned Git base, measures the output, verifies the review and signs with a process-lifetime, non-extractable host key. |
| SandVault `review` process | Runs the real opposite-family reviewer. Publishes the public descriptor and returns a fresh native judgment on a private pipe. It receives no signing capability. |
| Workspace cell | Checks the signature against its deployed public key and rechecks assignment and blocking impacts at the write. |

The host verifier generates the Ed25519 key in memory. Only the host
evaluates citations, records eligibility, issues permits and signs. Its
private channel sends the review process a challenge and the review
packet. The client cannot request a signature on that channel. The cell
requires a version 3 descriptor and binds the host signer and reviewer
to separate identities. Changing a client descriptor cannot replace the
public key of a running cell.

SandVault 1.48.0 permits writes throughout a profile's home and shared
workspace (installed `libexec/sv`, lines 2242–2252). A default worker
can run shell commands there. Claude's installation and the Codex
response schema would both be in reach of another default worker.
Running the two commands in sequence or making a temporary directory
does not isolate either file. This is why the reviewer needs separation
even though the worker cannot read a host key. The host can launch a
new shell in a profile it owns. Trust in the host operator is explicit.

The verifier accepts only a challenge, an inspection request, a specific
Git permit request or the finalization of an existing inspection. It
accepts no command strings, public keys, measurements, reviewer endpoints
or verdicts from the applicant. The guest checks the native application
signatures. Both reviewers must approve, one after the other, if the
operator has no independently authenticated family binding. An approval
covers the exact staged tree. The service reads the final commit bytes,
verifies a single parent and tree and binds the resulting revision to
the signed update. A replay cannot renew a signature's lifetime.

## Isolated installation and upgrade

Use a disposable workspace and a trusted checkout. Never run these steps
against a standing Hub without separate deployment authorization.
`node scripts/enforcement/verifier.mjs identity` is a read-only check of
the host, existing `default` worker and separate `review` account. It
does not build a profile. The launch uses `--no-build` and has no fallback.
Both native CLIs must have their own working login in `review`. Do not
copy a host login or Hub token to either guest.

The verifier runs outside both clients. Use a private directory (0700)
outside the checkout. Its `policy.json` (0600) starts with the observed
numeric `clientUid`, `guestUid` and the application's approved argument
lists, for example `"applications": [["node", "app.cjs"]]`. The operator
selects these in advance. The client cannot substitute a test command.
For managed work, preserve the exact original request as `managedSource`,
including trailing newlines. The reviewer receives the source, candidate
changes and independently collected evidence. Keep secrets out of all three.

Run the following from the operator's terminal with a Node release that
supports `--disable-sigusr1`.

```sh
node --disable-sigusr1 scripts/enforcement/verifier.mjs serve /private/path/to/state
```

The verifier prints the path of the new public descriptor. In a separate
trusted terminal set `UNICOMPLEX_REVIEW_KEY_FILE` to that path before
`./scripts/setup-project.sh /absolute/path/to/project`. Setup **rebuilds the
Hub**. It pins the descriptor, mounts the public key for the cell deployer
and installs Git pre-commit and pre-push checks. A missing descriptor
or a different existing pin stops setup. Never replace a standing Hub.
Use `--host-only` only for an authorized host-only deployment.

Before review, supply the verified `workspaceId`, `teamRunId`, loopback
`hub` URL ending in `/mcp/modern`, operator-owned self-contained bare
Git mirror path `repository` and 40-digit starting commit `base` in the
policy. For managed work include `supervisor` with the actual supervisor
agent ID. A protected Hub needs its credential at `hub-token` (0600) in the
operator directory. Type `bind` on the verifier terminal to confirm the
initial enrollment. A fully populated policy binds at startup. Existing
fields cannot be changed at bind. Subsequent policy changes hold review.

For disposable trials set `UC_TRIAL_PUBLIC_DESCRIPTOR` instead. The trial
drivers use independent state and print binding details for completion
trials. `UC_TRIAL_BIND_INTERACTIVELY=1` pauses an interactive driver before
it checks the signed binding. Only the verifier terminal can bind a new
workspace. Do not share the trial descriptor with a live deployment.

If an existing project has no verifier pin, the client reports the missing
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
   privately. The verifier runs the approved application in a fresh
   directory in the default profile. It compares the actual tree and sends
   its own observations to the reviewer. Keep secrets out of both. For exact trailing whitespace also run
   `UC_DIRECT_USE=1 node /absolute/path/to/plugins/unicomplex-impact/exercise.mjs node app.cjs`.
   That launcher captures the process output before the client renders it.
3. Run a separate `git commit -m 'message'`. The hook checks the staged
   paths, requests independent review, then rechecks the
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
the checkout, owned by the operator with mode 0600. The verifier repeats the
measurements against the reconstructed tree before requesting review.
Both reviewer criteria must be strong and cite the packet. The cell checks
the signed update independently. A worker resolution is separate from a
product acceptance.

## Blocking handoffs

A channel post in an active problem addresses its assignee by default.
Use `recipientAgentId` to address a different member explicitly. A post
without a target stays in the discussion. A delivery warning targets the
original sender and cannot trigger a chain of more warnings.

The idle watcher and the next covered mutation or Stop independently
surface the problem and message IDs. The worker bridge provides
`read_message` and `reply_message`. A channel notice can interrupt once.
Only an unresolved blocking impact keeps the mutation held. Read the
message with `readChannel` and `messageId`. No untrusted message text goes
into a queue or hook. A message in a pre-upgrade journal has no recorded
recipient and remains available through its channel.

Look for `delivery` in `readChannel` and `listImpacts`. The cell stores
`recordedAt` on creation. Recipient transport reports add the first
`queueFailedAt`, `queuedAt` or `hookOfferedAt` separately. They describe
a transport action only. A saved context, actual native tool response
or reply is needed to establish receipt. Queueing and hook notification
cannot acknowledge a change or authorize publication.

The notification cursor advances after successful handoff. A delivery error
leaves it in place, posts a sender-visible warning and retries. The next
covered mutating tool also checks the durable inbox. A recipient reads the
change, replies in the affected channel and responds with `accepted` or
`not_applicable`. The impact stays pending while the recipient waits.
Only the sender can normally clear it with `acknowledgeImpact`, disposition
`cleared` and a note. Re-read the impact on a clearance notification.

If a sender is unavailable, the project owner can inspect the response by
entering `clear IMPACT_ID` on the running verifier’s terminal. The recovery path requires an explanation,
explicit confirmation and device-owner authentication. The approval covers
that impact and recorded response only. A recipient must respond first.
It cannot approve a result.
Interactive owner authentication still needs a live operator trial.

## Trust boundary and verification

**Outstanding limits.** Only one pinned project, base and active review
session are supported per isolated deployment. Exiting the host verifier
destroys the private key. A lost guest connection stops new approvals. Existing records and public keys remain, but
new work requires a fresh trusted pin and deployment. A restart cannot
re-authorize old permits. The Git snapshot currently covers regular
files, at most 256 changes and 10 MiB of base64 content. The application
export allows at most 1,024 files and 8 MiB. Larger trees, links, merge
commits and unsupported observations remain unverified.

The installed operators, deployment control, running processes, native
binaries, authenticated accounts and application environment must be
trusted. This design does not claim protection from runtime compromise,
debugger access, replacement of the Hub or a hostile deployment operator.
No direct-use trial has established the two-profile boundary yet.
The shell hook checks directly named scripts for literal publication
commands and attempts to disable hooks. An indirect script can still invoke
Git with `--no-verify`, automate another application or use a remote API.
This leaves local publication outside those checks open. A five-second
permit bounds the interval between
the host's live impact check and Git's offline consumption. A new impact
in that interval may miss the commit check. The Hub independently checks
pending impacts when processing a terminal command. An untrusted deployment cannot establish authentic review.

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
