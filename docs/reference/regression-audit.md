# What the regression workflow exercised

At [55d5a7d](https://github.com/Kastalien-Research/unicomplex/tree/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658)
the [workflow](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/.github/workflows/ci.yml)
ran 16 worker cases and 15 wiki cases in three scripts. **Zero of those
31 cases launched a signed-in Claude Code or Codex session.** This count
covers the three scripts below. It does not describe every repository
test or separately launched live run.

## Worker cases

Each [case](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/scripts/test-workers.mjs)
appears in one row, grouped by the boundary it exercised.

| Cases | Starting lines at 55d5a7d | What ran |
| ---: | --- | --- |
| 2 | 142, 159 | Temporary shell files stood in for client executables. The first checked path selection. The second ran a shell recorder and compared launch arguments and environment. |
| 1 | 234 | The app-server transport read a scripted Codex conversation, including the final answer. |
| 3 | 276, 303, 344 | Local functions returned Hub replies to the worker bridge. |
| 2 | 469, 487 | Local functions replaced guest execution and Hub calls in supervisor failure and cancellation cases. |
| 4 | 64, 119, 190, 217 | Supplied activity, identity, hook or Claude event records exercised validation and parsing. |
| 1 | 393 | A real wiki received simulated client callbacks through the bridge. |
| 1 | 83 | A temporary Express server ran the real token middleware against fixture endpoints. |
| 2 | 50, 449 | Filesystem permissions and a real Git bundle were checked without a live worker. |

The second executable case mentioned notifications in its name. It did
not invoke the watcher, send a queued notice, remove the saved executable,
observe a retry or check what a busy recipient saw. Both shell-stand-in
cases have been removed from the repair. The
[delivery driver](../../scripts/enforcement/live-impact.mjs) exercises
the actual clients and inspects both the durable cursor and the recipient.

## Wiki and channel coverage

The [nine wiki cases](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/scripts/test-wiki.mjs)
use local enrollment and hook inputs or an MCP SDK client talking to real
wiki processes. The [six review cases](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/scripts/test-review-wiki.mjs)
include two cases repeated for each client plus two CLI and ledger checks.
A separate [channel smoke command](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/scripts/channel-smoke.mjs)
explicitly generates its own Hub events and uses a real stdio transport.
It is outside the 31 cases.

[PR 50](https://github.com/Kastalien-Research/unicomplex/pull/50)
also reports real signed-in runs of both SandVault workers. Its described
handoff arrived while the supervisor was offline and was processed on
resume. That evidence does not establish delivery to a busy host client.
The [old watcher](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/plugins/unicomplex-impact/project.mjs#L291-L334)
used the saved executable and advanced its cursor after the send. A failed
send could exit the loop without a retry or sender warning.

## Why a record could still say resolved

The [old cell reducer](https://github.com/Kastalien-Research/unicomplex/blob/55d5a7df6d1ec7857bd76cd7bb82e75a10ff5658/src/celld/domain/reducer.ts#L350-L426)
checked intent generation and pending blocking impacts if an intent
existed. It accepted a terminal update without a review signature, an
opposite-family judgment or an independent observation. The journal then
preserved that update. The [former grading machinery](https://github.com/Kastalien-Research/unicomplex/commit/6b23f69)
had been removed. A separate memory verifier did not guard this write.

GitHub lists two review submissions on PR 50, both comments. Neither
records an approval. GitHub alone cannot tell us whether another review
occurred elsewhere. The enforceable gap is in the old write path itself.

See [the direct-use guide](enforcement.md) for the required observations.
The draft's CI status alone cannot establish native delivery, application
behavior, account isolation or adversarial approval of the draft.
