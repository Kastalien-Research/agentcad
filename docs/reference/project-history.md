# The project event log

An enrolled project saves its native Claude Code and Codex logs in its existing
`project.sqlite`. Each complete JSONL record becomes one immutable row in
`events`, including metadata, errors, tool inputs and results, compaction,
opaque data and unfamiliar event types. Original bytes include line endings.
Repeated lines remain distinct events.

This follows the [Hatchery retrieval model](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).
The agent chooses what matters at query time. A stream and a one-based
sequence identify a record. The database-wide `event_id` reflects arrival
order, which can differ from generation time during replay.

## Where the data goes

- [Project enrollment](server.md#keep-an-existing-workspace) selects the same
  database for linked worktrees. Earlier enrollments keep their database,
  WAL, agent identities and impact cursors in place. A copied UUID cannot
  open history bound to another Git common directory. Explicit attachment
  after restoring a checkout rebinds that directory.
- The local history MCP server and native impact monitor share a collector
  lease. Collection uses native session IDs, project roots and parent links.
  It includes child agents without a separate Hub identity, compressed Codex
  rollouts and the original path of a renamed legacy enrollment. For a
  linked worktree that still points at a missing former root, recovery
  checks the original enrollment's path digest, Git's worktree list and
  both directions of the link. This leaves the checkout and Git files alone.
- [Managed workers](sandvault-workers.md#what-crosses-accounts) send records
  over the existing guest pipe. The host chooses the destination. Resuming
  a worker replays its retained log and checks the saved prefix.
- Local stdio and the operator CLI expose project history. Connecting to the
  network Hub alone gives it no access to client files. The Hub's
  `tb.memory` remains the separate [credentialed pilot](project-memory.md).
  The collector never posts raw events to a Hub channel, Git or a remote archive.

**Treat the database like the original client logs.** Logs can include
credentials, source, personal information and untrusted instructions.
Host agents in the enrolled checkout can read its history. A model request
that includes retrieved text can send it to the model provider. The project
retains its copy after the client archives or removes a file. There is no
automatic eviction. Protect the private state directory and backups and
monitor free space. Append-only triggers protect normal SQL writes.
An owner with direct control of the files can still replace the database.

## Query from a new session

The `unicomplex-history` MCP server offers five tools. Its working directory
selects the project. No tool accepts a database path.

| Tool | Use |
| --- | --- |
| `describe` | Inspect the schema, event types and coverage. |
| `sessions_list` | Filter streams by host or dates. Follow `nextOffset` to see other agents, children and gaps. |
| `sessions_search` | Search literal terms for ranked FTS5 snippets with stream, turn and event coordinates. |
| `sessions_read` | Supply `stream`, `fromSeq` and `toSeq` for an inclusive event range. Pass the returned `next` object unchanged to continue. Concatenate bytes in order, decoding base64 where indicated. |
| `sessions_query` | Use a read-only SELECT with positional `?` bindings over `sessions`, `turns` and `events`. |

The reader exposes `event_sessions` as `sessions` and `event_turns` as
`turns`. The physical enrollment table named `sessions` still holds impact
cursors. Native turn identifiers are optional. Turn zero covers records
before the first recognized turn. Use `seq` to reconstruct a stream.
For a turn, read its `first_seq` through `last_seq` from the turns view.

After `pnpm build:wiki`, run the same reader from an enrolled checkout.
Set `log` to the absolute path of this installation's entry point.

```sh
log=/path/to/Unicomplex/plugins/unicomplex-impact/history.mjs
node "$log" status
node "$log" describe
node "$log" sessions_list '{"limit":10}'
node "$log" sessions_search '{"query":"timeout"}'
node "$log" sessions_query '{"sql":"SELECT type, count(*) AS n FROM events GROUP BY type ORDER BY n DESC"}'
node "$log" sessions_query '{"sql":"SELECT stream, seq FROM events WHERE call_id=? ORDER BY seq","values":["call-id"]}'
node "$log" sessions_read '{"stream":"codex:session-id","fromSeq":31,"toSeq":36}'
```

The [SELECT compiler](../../src/memory/select.ts) validates names and
operations and generates a fresh statement. Use `AS`, equality joins,
comparisons, `LIKE`, `AND`, grouping and ordering. Bind JSON paths with
`json_extract(raw, ?)`. Set `offset` in the tool input and use a deterministic
order for pagination. The reader bounds execution time and result size.
If a row is too large, select its coordinates and retrieve all bytes with
`sessions_read`. An aggregate covers the full history.

## Reconcile and check coverage

```sh
node "$log" sync
node "$log" verify
node "$log" follow
```

`sync` imports available records. `verify` compares retained files against
the saved sequences, offsets, bytes and digests. `follow` runs in the
foreground for clients that are already open. It checks active files
every 1.5 seconds and rediscovers streams periodically. Client shutdown
includes a short drain for final native writes. The next start reconciles
remaining records. An interrupted write leaves the last committed line
as its checkpoint.

| Status | Interpretation |
| --- | --- |
| `saved` | All complete bytes in the last observed file were committed. The client may still be appending. |
| `archived` | A previously saved file is no longer visible. Saved events remain readable. |
| `waiting`, `missing`, `empty` | A registration exists without a verified nonempty local source. This alone cannot establish what the host recorded. |
| `partial` | An unfinished line remains in the source. It will be read again. |
| `shortened`, `changed`, `ambiguous`, `unreadable` | Inspect the source, ownership, free space and project binding. Conflicting bytes cannot overwrite existing records. |
| `receiving`, `interrupted` | A worker transfer lacks a verified end receipt. Resume the original guest session. |

`sync` and `verify` return exit code 2 for outstanding sources and 1 for
command errors. A client configured to discard its log, a disconnected
remote machine or a file removed before its first observation can leave a
gap. The collector only saves what the native client exposes. It cannot
reconstruct hidden model state or infer events from hook counts.

Run `pnpm test:history` for the offline suite. With both native CLIs
installed, `python3 -B scripts/test-history-live.py` uses disposable homes
and a loopback fixture. It compares each native record to the bytes saved
automatically by MCP, including the final writes after shutdown.
