# What can authorize a result

**Draft only. Do not deploy.** The earlier implementation allowed an
ordinary application to read the host signing key and approve its own work.
Managed installations now keep a persistent key on the trusted host. Only
the verifier runs the signing code. The worker and reviewer must run under
different SandVault users. A real worker denial, an honest approval and
a second accepted commit after restart are still outstanding. Earlier
single-account proofs do not qualify this version.

A problem stays open until the cell verifies a review for the exact output,
owner, workspace, intent generation and team run. The owner must hold an
active intent and have no pending blocking impact. Another member cannot
close it. Historical terminal problems remain readable. The filesystem
backend cannot issue new verified terminal results.

## Who does what

| Process | Authority |
| --- | --- |
| Ordinary compatibility deployment | Requests a review from a native hook. Its local stdout record triggers a check and cannot grant one. |
| Managed worker | Runs in the existing SandVault `default` profile. Has no publication key. |
| Operator's verifier | Reads the assignment from celld, reconstructs the changes against an independently pinned Git base, measures the output, verifies the review and signs with the private host identity. |
| SandVault `review` process | Runs the real opposite-family reviewer. Publishes the public descriptor and returns a fresh native judgment on a private pipe. It receives no signing capability. |
| Workspace cell | Checks the signature against its deployed public key and rechecks assignment and blocking impacts at the write. |

In a managed installation the host verifier persists an Ed25519 key at
`managed-signing.pk8` (0600) in its private directory (0700). Each process
imports the key with export disabled. **All code with the host user's full
privileges is trusted and can read this file.** Do not run candidate code
or an unsupervised coding client with those privileges. Only the host
evaluates citations, records eligibility, issues permits and signs. Its
private channel sends the review process a challenge and the review
packet. The client cannot request a signature on that channel. The cell
requires a version 4 descriptor and binds the host signer and reviewer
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

The verifier accepts a binding challenge, a saved plan ID for coverage
review, an inspection, renewal, publication check, a specific Git permit
request or finalization of an existing inspection. It accepts no shell
commands, public keys, measurements, reviewer endpoints or verdicts
from the applicant. The guest checks the native application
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

### Managed installations

Use an operator-owned directory (0700) outside the checkout and shared
workspaces. Keep its canonical path short enough for a Unix socket. In
`policy.json` (0600) supply the numerical `clientUid` and `guestUid`, a
private self-contained bare Git mirror path as `repository`, a trusted
initial commit as `base`, and the absolute path to the original private
request as `managedRequest`. Alternatively `managedSource` can contain its
exact text. Pin one request per supervisor run. A changed request holds the
running verifier. Start a new supervisor after changing the request. Keep
secrets out of requests, diffs and observations.

With the two profiles already available, the following commands prepare
a **disposable** deployment. Setup **rebuilds the target Hub** and installs
client and Git hooks. Keep this separate from a standing installation.

```sh
export UNICOMPLEX_VERIFIER_STATE=/private/path/to/state
./scripts/setup-project.sh --sandvault /absolute/path/to/project
pnpm supervisor codex /absolute/path/to/project --request /private/path/to/request
```

Setup records the verified supervisor, workspace, team run and Hub
credential location in `enrollment.json`. It pins the public descriptor,
enables the managed route for all worktrees of this enrollment and never
creates a vault. Host tools in managed mode are restricted to Unicomplex
coordination. Native editing, shell, unknown tools and other host sessions
are denied. Stop remains available. A session opened in a different folder
also checks direct file targets, move endpoints, patch headers, linked
worktrees and literal shell paths. The check follows symbolic links and
existing parents of new paths. Private verifier storage is covered before
an unenrolled session can return. This does not resolve arbitrary code in
scripts, dynamically constructed names, hard-link aliases or filesystem
changes after the check. These hooks cannot prevent an operator
running a different program or disabling the plugin outside a session.

The supervisor opens the verifier on the first review, checks a signed
challenge against the pinned key, supervisor, request and workspace, and
closes its own child on exit. A subsequent request can start the verifier
again after a crash. A healthy operator-started verifier is reused. A busy
or mismatched service prevents approval. The same protected key and descriptor
survive a restart. Missing, changed or insecure key material requires operator
recovery. An unfinished inspection must run again after restart.

The verifier keeps reconstructed Git objects in the private mirror. A new
base must match the original pin, an earlier signed resolution read back
from this workspace and the local review journal, a base admitted by the
owner, or a commit reachable from `refs/heads/main` fetched from the
operator's optional `trustedMain` HTTPS repository URL. A branch cut from
main stays usable when another change lands. An unrelated commit in the
same mirror is insufficient. Fast-forward history is required after the first fetch.
Configure branch protection and any required authentication on that trusted
upstream independently. The verifier never uses the applicant's remote.
A manual commit is allowed locally. To use it as a new base, bring it
through the trusted main branch or admit that single commit locally.

### Local commits, merges and recovery

Run the following from the trusted installation at your own macOS login
shell. Use the same `UNICOMPLEX_STATE_DIR` as setup if you customized it.
After reviewing your own commit or merge, select the checkout with that
commit at HEAD. Copy the full commit ID from `git rev-parse HEAD`.

```sh
node --disable-sigusr1 scripts/enforcement/operator.mjs base /absolute/project FULL_COMMIT_ID
```

The command displays the project, commit, parents and change summary. It
requires the exact ID and device-owner authentication. It imports Git
objects into the private mirror and reads back one project-bound owner
record. An imported object alone is insufficient. No author identity,
task result, acceptance or permission to publish follows from this action.
It works for a manual merge that shares history with the initial pin.
Launch a new worker on the admitted commit. Its own reviewed change must
have just that parent. A worker cannot include a merge in its submission.
If the personal commit is still private, worker status includes
`localBaseNotice`. The supervisor can work on that exact base and obtain
review. Applying and publishing the result still require the parent to
have its own acceptance or to be reachable on origin. Owner admission
alone cannot publish a personal commit.
For a large local history beyond the import limit, use protected main.

If the supervisor breaks, close its sessions and pause that project's
managed service from your terminal. The pause and resume commands require
device-owner authentication. They work with the Hub, supervisor and
review profile offline. The setting covers all linked worktrees.

```sh
node --disable-sigusr1 scripts/enforcement/operator.mjs pause /absolute/project
node --disable-sigusr1 scripts/enforcement/operator.mjs resume /absolute/project
```

While paused, work directly in your own editor or terminal. Native agent
tools stay restricted. The project cannot start a new supervisor or issue
a new verification through that enrollment. Pause does not stop an
already running shell, delete the enrollment or revoke a receipt already
issued to the Hub. Keep existing hooks and records. After repair, resume
and start a fresh supervisor. The device-owner path still needs a real
operator trial.

### Ordinary compatibility installations

Keep these physically separate from trusted managed hosts. A compatibility
deployment uses an ephemeral key. No private key is written for it. It
cannot grant a managed result or replace a managed pin. Its operator runs
`node --disable-sigusr1 scripts/enforcement/verifier.mjs serve /private/path/to/state`
and supplies the printed public descriptor as `UNICOMPLEX_REVIEW_KEY_FILE`
to the separately authorized `--host-only` installation. Supply the verified
`workspaceId`, `teamRunId`, loopback `hub` ending in `/mcp/modern`, `base`,
`repository` and approved `applications` in the private policy, for example
`"applications": [["node", "app.cjs"]]`. A fully populated policy binds
at startup. Only the operator terminal can confirm newly supplied enrollment
fields with `bind`. Keep any protected Hub token in `hub-token` (0600).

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
   Git consumes a signed one-use permit for that index and parent in
   `pre-commit`. The `prepare-commit-msg` hook checks the same tree,
   signature and Git process again. A script skipping `pre-commit`
   cannot provide that prior consumption. Its short validity allows a
   network-restricted Git process to verify the permit offline.
   Publication checks also bind push to the reviewed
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
Startup requires a valid managed verifier pin. A missing or invalid pin
stops the managed supervisor. With a valid deployment, a missing approved
application holds ordinary writes and leaves read-only investigation
available. Worker status names the missing setup. Restart the supervisor
after repairing the private policy.
For ordinary language, configure trusted `applications` in the private
policy, for example `"applications": [["node", "checkout.cjs", "declined"]]`.
The worker cannot choose an executable. The verifier exports the reviewed
tree, runs the approved program in the default vault and sends the original
request, assignment, diff, actual entry point and stdout for review.
No output or missing coverage leaves the result unverified. A worker's
own report cannot supply this observation. Where the acceptance gates are
installed, mandatory preflight still applies before implementation.
Each additional exact file requirement occupies one line such as
`Write notes/label.txt exactly "Delivered\\n"`. Use `Delete "old/value.json"` to
require removal of a tracked UTF-8 file. The runner checks the original
tree and distinguishes an absent entry from a truncated or replaced file.
Missing targets hold implementation. After a deletion reaches the branch,
a restart repeats the original plan's controls for publication. It cannot
qualify a second attempt on the missing file. The automatic deletion check
cannot be replaced with a proposed contrast. Keep the request file
outside the checkout, owned by the operator with mode 0600. The verifier repeats the
measurements against the reconstructed tree before requesting review.
Both reviewer criteria must be strong and cite the packet. The cell checks
the signed update independently. A worker resolution is separate from a
product acceptance.

### Observing a command

For “Running node greet.mjs prints hello”, the private policy must already
allow `["node", "greet.mjs"]` in `applications`. A bare entry point also
permits bounded arguments after the script, such as `--json`. Policy rows
that include arguments require an exact match. An interpreter flag before
the script or a different entry point is refused. Supply the current
`pin` from `managed_outcome` and the following `checks`
array to `propose_checks` before the first write assignment.

```json
[
  {
    "id": "line-1",
    "method": "program",
    "argv": ["node", "greet.mjs"],
    "scope": ["greet.mjs"],
    "weak": "nonempty-stdout",
    "expected": "hello\n",
    "nearMissOutput": "jello\n",
    "positive": [{"path": "greet.mjs", "text": "console.log(\"hello\");\n"}],
    "nearMiss": [{"path": "greet.mjs", "text": "console.log(\"jello\");\n"}]
  }
]
```

Each example starts from the same committed base. Use a full UTF-8 text
replacement, `null` to remove a file, or an empty array for the unchanged
base. Only the example trees receive those edits. An optional
`"absent": ["config.json"]` removes that input from **every** observation,
including candidates. To check both missing and present config files,
submit consecutive entries with the same source line ID and different
input conditions. Use `{"id":"line-2","method":"builtin"}` to retain an
existing mandatory observation on another line. Cover every nonblank
source line in order. Limit the plan to eight program observations and
128 KiB of proposals. A controlled invocation replaces the corresponding
extra application run. Other configured applications still run separately.

To exercise a malformed config file, supply
`"inputs": [{"path": "config.json", "text": "{"}]`. The host applies the
same bytes after all example or candidate changes. Fixed inputs cannot
overlap the entry point or the declared implementation paths. The vault
receives read-only copies. The runner checks each copy's identity, mode,
change time and bytes again after exit. This detects changes to the copy
but cannot isolate two processes sharing a guest account. The authoritative
bytes remain in the private host plan.

The host exports committed files to the default vault. It keeps the
comparison, plan, labels and expected values private. The approved program
receives its arguments and its own files. The host checks the entire UTF-8
stdout including final newlines. Both examples must exit normally with
the same `expectedExit` (default zero). To require exit 2 with a diagnostic,
set `expectedExit` to 2, `weak` to `exit-code`, and `expectedStderr` and
`nearMissStderr` to the two exact error messages. Use empty strings for
`expected` and `nearMissOutput` when stdout must be empty. The other weak
observations are `exit-zero`, `nonempty-stdout` and `nonempty-stderr`.
A signal, timeout, other exit code, identical input or incorrect output
keeps the plan held. A candidate must produce the exact expected output
and exit status.

Before dispatch the verifier reads the saved pin, reconstructs the
source and controls from the private mirror, and requires independent
review of coverage and contrast. The host retains this signed judgment
in `plan_reviews` separately from trials. If the proposing family is
unbound, both native providers must agree. A refusal or missing review
keeps implementation held. Inspect `gaps` and `coverage.findings`, then
resubmit repaired examples with the current pin. Each proposal and
restart creates a fresh pin with fresh trials and a new review. The
verifier repeats every measurement independently before reviewing an
output. The plan review cannot grant a completion or a Git permit.

When a command proposal fails, the orchestrator can replace it with
`http-status` if the original request states a route and status that the
host can resolve from the committed `uc.http/1` table. This repair keeps
the same source, base and other observations. It requires a fresh pin and
three observed HTTP responses. It cannot replace an approved command
plan or one that has already measured a candidate.

The host keeps an established HTTP observation for its original clause
across restarts. Printing the expected status cannot replace it. Before
returning permission from the first admitted writer's `SessionStart`
hook, the supervisor saves the plan identifier, worker and digest of the
mandatory checks. A read-only investigation or a failed preflight leaves
the plan open to repair. Prior candidate measurements, including failed
ones from versions without the startup record, also freeze the checks.
A refused replacement leaves the active pin intact. Repeat the same
controls to continue or have the owner amend the original request.

The same words can start a new request after the accepted commit has
become a strict ancestor of the checkout. The supervisor verifies the
signed completion against its saved acceptance and measurements before
leaving those earlier checks out of preflight. It preserves the original
records. At the accepted tip, the original program checks still replay
for publication. Moving to a different branch or making a later commit
cannot release an unfinished request. If the verifier's evidence is
missing, the earlier checks stay in force.

This observation measures process exit and output. It cannot prove a screen became easier
to read, a remote recipient received a message or an external side
effect occurred. Report the exact unmeasured clause and leave it held.

### Recovering a finished worker

Restart the supervisor with the same original request. Check
`managed_outcome` for held assignments and application output changes.
If the runtime or evaluator changed, call `review_worker` with the
finished worker's ID. The verifier can only renew the exact retained
revision. It repeats the controlled measurements and requests independent
review in a fresh session. It keeps the previous inspection and completion
and reads back the new signed inspection. Missing or refused reviews hold
the result. A failed review requires repair through a new assignment.
Use a fresh ballot and nomination if acceptance is still outstanding.
Never use `finish_worker` twice for one assignment.

An approved renewal identifies the exact evaluator and collector that ran.
The verifier and pre-push hook can use that signed inspection after an
upgrade while preserving the original evidence, manifest, project, team
and checkout checks. The hook verifies it inside the signed push permit.
Without a valid renewal, an evaluator change holds publication.

### Managed publication

Use a feature branch without pending tracked edits and one matching fetch
and push URL for `origin`. The host verifies the branch, GitHub origin
and installed hooks before dispatching a writer and again at acceptance.
It keeps a digest of the checkout path, branch and URL. Only the operator's
private policy can select `"delivery": "local"` for isolated work with
no origin or a local bare repository. The default is GitHub delivery.

An older receipt with no destination or a default-branch destination
requires `bind_accepted` on the correct feature branch. This supervisor
action accepts no parameters. It rechecks the signed result, request,
checkout and origin. It records one binding separately and preserves the
original acceptance. A valid feature destination cannot be redirected.
The same branch and base cannot receive two competing acceptances.

The host orchestrator calls `apply_accepted` to fast-forward the feature
branch to the reviewed child, and `publish_accepted` with a PR title and
body. Workers have neither tool. Neither tool accepts a revision, remote,
branch, command or merge option. A changed request, missing review, pending
blocking report, changed checks, ambiguous receipt or missing hook holds
delivery. A fresh supervisor can check the accepted revision after a
restart without accepting it again. The original signed assignment and
the later measured attempt have separate identities.

An empty example patch means to run the command as it was before the
change. After applying an accepted command change, the supervisor reruns
both examples on the original parent for publication. It checks the saved
plan and the exact child at HEAD. A later edit or a different request
cannot reuse this path. `managed_outcome` holds new implementation while
these controls are in use. Call `publish_accepted` to finish delivery.

Git checks for conflicts during the fast-forward with
`--no-overwrite-ignore`. It refuses a file or directory collision even
when the path is ignored. Unrelated untracked files can stay in place.

Publication reads the default branch from origin. It pushes the precise
commit through the installed pre-push check. It uses GitHub CLI to find or
open the same-repository PR and returns its verified link and branch.
Retrying after a partial failure repeats the reads. If the remote already
has this commit it skips the push. No merge is requested.

The supervisor and installed Git hook compare the outgoing commits with
the current branch tips advertised by origin. Local tags and cached
remote-tracking branches cannot establish that a commit was published.
Each additional commit needs its own signed Hub resolution and acceptance
for the same destination. A refusal lists the unverified revisions. If
the default or feature tip is missing locally, the supervisor fetches its
objects without changing any ref, tag, `FETCH_HEAD` or checkout file.
A failed fetch holds publication and names the failed operation.

## Packages and a build

An approved application may need installed packages or a generated entry
point. Keep those settings in the operator's private `policy.json`. For a
TypeScript command that writes `dist/index.js`, the relevant fields are

```json
{
  "applications": [["node", "dist/index.js"]],
  "build": ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]
}
```

Omit `build` for source programs. It is one fixed argument list. It can
also name a script such as `["npm", "run", "build"]` or
`["pnpm", "run", "build:local"]`. Each observation starts in a fresh
export in the default vault. The build runs there first with a 90-second
limit, followed by the approved program with a 30-second limit. The
environment tells pnpm to keep the installed version for nested scripts
and use offline mode. A failed build, missing output or missing package
holds the observation. The diagnostic distinguishes an approved base,
a proposed example and a candidate. A TypeScript code and location are
labeled untrusted. A worker's earlier build cannot supply the reviewed output.

These program checks wait for exit. A server that keeps listening will
time out. Use a separate request and response observation for a server,
with a disposable port and data directory. For Unicomplex itself, never
start its server with default settings in a trial or use port 1731.

For a single Node root, the host takes the dependency declarations and
`pnpm-lock.yaml` or `package-lock.json` from the private mirror at the
operator's approved base. It installs from that frozen lock with lifecycle
scripts disabled. The installer receives a minimal manifest, a disposable
home and no project config, credentials or candidate files. An existing
verified pnpm store can supply package copies. A cold install requires
access to the approved public packages. Local dependencies, workspaces
with multiple importers, private registries and packages that require
install scripts are outside this path.

The program plan binds the digest of the installed packages, the
dependency inputs and the build command. Both examples, every candidate
and the verifier's independent reruns use that environment. The saved
trial includes the digest of the actual entry point. `managed_outcome`
shows preparation failures under `gaps` and candidate failures under
`outcomes[].diagnostics`.

The cache lives under a random host-owned directory in `/private/tmp`.
Only the host and the default worker group can traverse it. The worker
gets a temporary read-only `node_modules` link. The host checks permissions,
file contents and link destinations before and after use. The private
state records the approved digest. If the system removes a cache, a fresh
install must reproduce that digest. A modified tree stays held.
Changed locks or dependency declarations require an operator-approved
base. Preserve the existing base and receipts when preparing that change.

From a trusted Unicomplex installation, run
`node scripts/enforcement/check-packages.mjs`. It exercises the host
installer, a small TypeScript application and this repository's own
`pnpm run build:local` in separate disposable directories. The repository
build uses the observation process options on a fresh export of HEAD and
checks the generated `dist/index.js`. Use `--repository-only` to run just
that part. These diagnostics do not establish guest permissions, client
execution or approval.

After provisioning both profiles, run
`node scripts/enforcement/live-packages.mjs` separately. It builds and
runs the TypeScript command in the default vault. It checks that the
actual guest can read the packages and cannot open them for writing,
and that broken builds and altered dependency declarations are refused.
This command has not run on the current revision.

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

The cell records the response and a notice to its sender together.
The notice goes to an active assignment of the sender if one exists,
otherwise to the affected channel. The response stays on the impact.
Begin a reply in the affected channel with `[IMPACT_ID] ` so a managed
sender can retrieve it without receiving unrelated conversations.
The managed `reply` tool supplies this prefix automatically.

Managed senders use `read_response` and explicitly call `clear_response`
with a reason if satisfied. The bridge checks the originating change,
recipient, and current discussion, then reads back the clearance.
Changing the linked discussion requires another read. An idle managed
recipient resumes on clearance. A managed sender can end its turn while
waiting, but the supervisor keeps the worker available until its outgoing
holds have been cleared. An older Hub without the response query cannot
accept a blocking report from this bridge.

If the recipient never answers and the objection no longer applies, only
the sender can normally retract it. Use `list_reports` and
`withdraw_report` in a managed worker, or `acknowledgeImpact` with
disposition `withdrawn` and a nonempty reason in `note` from the Hub.
The cell saves `impact_withdrawn` and a notification to the recipient
in one transaction. It preserves the original report and records who
withdrew it, when, and why. No answer, clearance or approval is inferred.
The first recorded response rules out withdrawal. A withdrawal rules
out later responses. Expiry of a lease cannot lift an existing hold.

Resolved and closed tasks receive no new holds. A later report matching
their scopes, contracts or assumptions still finds them after lease expiry.
The response includes the ten most recent matches still awaiting publication
or of unknown status in `finishedOverlaps`, their total in `finishedOverlapCount`,
and separate counts for `publishedCount` and `finishedNoticeCount`.
A blocking report sends one warning per supervisor in their most recent
matching channel. It names up to ten tasks and gives the total. The
supervisor comes from the signed completion, with the original workspace
coordinator as the contact for older and ordinary results. Advisory reports
produce no warnings. A warning cannot reopen work or block a remote merge.

The journal retains every match. Call `listImpacts` with `finishedChangeId`
and use `nextFinishedOffset` as `finishedOffset` until it returns null.
Workers can use `read_finished` with their own `changeId` and `offset`.
The returned rows include the task, status, assignee and, when proven,
the main revision containing the result in `publishedOn`.

Only the managed verifier can supply a publication observation. If the
operator configured `trustedMain`, it fetches main into its private mirror
and checks up to 2,048 retained reviews in one Git history walk. The
cell checks the signature, workspace, team run and supervisor. Observations
expire after 60 seconds. Unchecked results, missing revisions and errors
leave warnings in place. Publication evidence cannot release active holds.

If a sender is unavailable, the project owner can inspect the response by
entering `clear IMPACT_ID` on the running verifier’s terminal. The recovery path requires an explanation,
explicit confirmation and device-owner authentication. The approval covers
that impact and recorded response only. For an unanswered report, the
separate `withdraw IMPACT_ID` command requires an explanation, confirmation
and device-owner authentication bound to that specific unanswered report.
Neither operation can approve a result.
Interactive owner authentication still needs a live operator trial.

Run `node --import tsx scripts/diagnose-handoff.mjs` for the component
diagnostic. It connects the production router, cell, worker bridge and
finish check in process using Node SQLite. It checks the saved journal,
restarts, stale responses and both withdrawal orderings. It exercises
zero native clients and supplies no direct-use acceptance evidence.
Optional file arguments are archived cell event journals with a completed
task and a file scope. The diagnostic replays each journal in a disposable
database. It retries the same report after a restart and checks both
notification paths and every page against the saved change. Add `--stress`
to also repeat the first journal's matching task 200 times with expired
leases. The original journals stay untouched.

Run `node scripts/diagnose-publication.mjs` to exercise the history walk
with a local Git merge, an unpublished branch, a tag and missing or
misnamed review references. It does not exercise an upstream fetch,
a managed signature or a native client.

## Trust boundary and verification

**Outstanding limits.** Only one pinned project, base and active review
session are supported per isolated deployment. Restarting an ordinary
compatibility verifier requires a new pin and isolated deployment. Managed
deployments persist their operator identity. The Git snapshot currently covers regular
files, at most 256 changes and 10 MiB of base64 content. The application
export allows at most 1,024 files and 8 MiB. Larger trees, links, merge
commits and unsupported observations remain unverified. The ordinary runner
exports tracked bytes into a fresh default guest. Both runners support
preinstalled runtimes and the [Node package and build path](#packages-and-a-build).
They observe a command through exit. Long-running services and other
package ecosystems need a dedicated runner. Managed exact-file checks
also measure the stored bytes.

The installed operators, deployment control, running processes, native
binaries, authenticated accounts and application environment must be
trusted. This design does not claim protection from runtime compromise,
debugger access, replacement of the Hub or a hostile deployment operator.
No direct-use trial has established the two-profile boundary yet.
The shell hook checks directly named scripts for literal publication
commands and attempts to disable hooks. The Git message check also rejects
unreviewed `git commit --no-verify` inside scripts. An indirect host script
can still skip the push hook, override Git configuration, automate another
application or use a remote API.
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
| `node scripts/enforcement/live-continuity.mjs /private/evidence` | Sequential Codex and Claude workers, guest file permissions, duplicate listener refusal on the isolated port and unauthorized Hub reads, channel-only wake-ups in the original sessions, denials of a non-writing Git preview, refused host submissions for each worker, two measured display outputs, independently signed results, a verifier restart and unchanged Hub ID |
| `node scripts/enforcement/live-impact.mjs` | Both native senders and recipients, saved cursor on queue failure, sender warning, retry, two denied edits, sender clearance and corrected disk contents |
| `node scripts/enforcement/live-upgrade.mjs` | One open Claude process across an upgrade, enrollment identity, normal edits, refused hook edits and private reads |
| `node scripts/enforcement/live-ordinary.mjs` | Git denial, native denial, app bytes, independent review, trailer, commit and signed readback |
| `node scripts/enforcement/live-ordinary.mjs question` | Question returned with a live open assignment |
| `node scripts/enforcement/live-ordinary.mjs report` | Reviewed application response without a commit |
| `node scripts/enforcement/live-ordinary-codex.mjs` | Reciprocal native implementation and review plus conditional push denial |
| `node scripts/enforcement/live-interactive.mjs /trusted/disposable/checkout /private/evidence` | Between-turn Claude monitor notifications, withheld edit, sender clearance and preservation of an existing enrollment |
| `node scripts/enforcement/live-git-relocation.mjs /private/evidence` | Previously generated hooks, script commits that skip pre-commit, missing runtime, moved checker, explicit recovery and preservation of the staged tree and custom hooks |
| `node scripts/enforcement/live-owner.mjs /private/evidence` | Operator-only macOS clearance and withdrawal on a disposable managed Hub, distinct signatures and unchanged task. Add `--negative-only` to exercise only refusals. |
| `node scripts/live-workers.mjs` | Two real guest clients, Decision Wiki holds, deletion, restart, discussion, denied unverified closure |
| `node scripts/live-workers.mjs --handoff` | Both managed sender and recipient directions, one native turn at a time. The driver restarts the supervisor between response and clearance, runs its usual inbox reconciliation, checks the resumed sessions and original trees, and verifies neither task was completed. |

The continuity driver checks both existing profiles before acquiring a
single-trial lock. It prepares a new mirror, private request and key and
never asks to create accounts. Its permission checks run as the default
guest. It submits invalid examples through the host for that worker's
identity. This does not prove that a native worker can reach the Hub or
that its attempted submission was blocked at the guest boundary.

Policy diagnostics and CI have no signing authority. They cannot substitute
for those observations. The command-position checks use the earlier
core-harness gate at `08d3216`. The reciprocal reviewer restores the
provider routing and citation checks from `748e6c8`. Activation does not
depend on a retry count or an agent declaring its own work reviewed.
