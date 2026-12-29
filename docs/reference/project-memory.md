# Project memory on one machine

This is an opt-in local candidate for the [project memory specifications](../research/project-memory/README.md).
An authorized successor can investigate unassigned work. A producer can contact a consumer, confirm a reply and detect stale inputs with history disabled. Experiments can reorder suggested evidence and tools for a question. They cannot change the wiki, tool catalog, accepted output or next model request.

**Use a disposable project and invented data.** This build assumes a trusted owner and cooperating processes under one Unix account. It does not protect against other processes with that account's file access. Neither installing the repository nor starting the Hub enrolls a project. The standard Hub has no memory port. Do not install this checkout over a live client, add a second wiki handler or collect real project traffic as part of this exercise.

## Start in a fresh checkout

Use Node 22.21.1, pnpm 11, Git and Python 3.11+ with SQLite for the optional query worker. The standalone package uses Node 24. Use the repository root as the current directory.

```sh
pnpm install --frozen-lockfile
pnpm build:wiki
pnpm memory --help
node --import tsx --test scripts/test-memory-client.mjs
```

The last command creates two linked worktrees in a temporary directory. An unassigned worker attempts three conversions through a real subprocess, with two failures and a passing result. Each operation starts another process. A new actor on the other host finds the approved results without a prior task ID, author or citation, checks the exact bytes and groups the attempts in SQL. A fourth private result stays out of view. Both host orders run. The test supplies the host callbacks directly.

For an interactive example, this shell block creates a service directory and two five-minute grants. The owner explicitly approves release of result text. Only this demonstration supplies a synthetic executor result. The test above obtains it from the child process.

```sh
set -eu
tmp=$(mktemp -d)
tree="$tmp/example"
authority="$tmp/service"
mkdir "$tree"
memory07() { node --import tsx scripts/project-memory.mjs "$@"; }

echo '{"enabled":["capture","bodies","share","team","sql"],"standing":["result"],"bodyKinds":["result"],"quotaBytes":1048576,"retentionMs":300000}' |
  memory07 init "$authority" "$tree"

until_ms=$(node -p 'Date.now()+300000')
memory07 grant "$authority" "$authority/source" <<JSON
{"actor":"writer","host":"executor","nativeSession":"w","sourceEpoch":"one",
 "tree":"$tree","snapshot":"s","environment":"test","validator":"v","toolVersion":"v1",
 "roles":["execute"],"audiences":["owner"],"destination":"operator",
 "shareKinds":["result"],"formats":["text"],"expires":$until_ms}
JSON
memory07 grant "$authority" "$authority/reader" <<JSON
{"actor":"successor","host":"codex","nativeSession":"s","sourceEpoch":"one",
 "tree":"$tree","snapshot":"s","environment":"test","validator":"v","toolVersion":"v1",
 "roles":["read"],"audiences":["project"],"destination":"model","expires":$until_ms}
JSON

echo '{"action":"sample","turn":"t","outcome":"failure","text":"Invoice rejected for wrong units"}' |
  memory07 call "$authority" "$authority/source" result attempt-1
history07() { memory07 call "$authority" "$authority/reader" "$1"; }
echo '{"audience":"project"}' | history07 sessions
hit=$(echo '{"audience":"project","terms":["invoice"]}' | history07 search)
ref=$(echo "$hit" | node -p 'JSON.parse(require("fs").readFileSync(0)).items[0].ref')
echo "{\"audience\":\"project\",\"ref\":\"$ref\",\"encoding\":\"text\"}" | history07 read
echo '{"audience":"project","sql":"SELECT kind, count(*) AS n FROM events GROUP BY kind LIMIT 10"}' |
  history07 query
```

Expect a partial session, the permitted sentence and one result row. The search returns a different reference from the writer's receipt. Change the result under the same request ID to see `KEY_REUSED`. To revoke a credential, use `memory07 revoke "$authority" GRANT_ID` with the `key` returned by `grant`. Discard the temporary directory after stopping the service. Never commit a key or pass its content as a command argument.

## Client and service boundaries

`memory07 serve "$authority"` runs a newline-delimited JSON server on a mode 0600 Unix socket under the private directory. Use `rpc` in place of `call` for a network-free socket request. The first operation negotiates `uc.memory/1` capabilities. Every call checks the token, expiry, revocation and project and worktree bindings. After an abrupt process death use `memory07 recover "$authority"` before restarting. Recovery refuses live sockets, different inodes and ordinary files. A stable nonce permits a compatible mutation retry after a lost response.

With the listener running, start a separate MCP process from the project directory. Substitute the absolute path to this build and the paths created above.

```sh
node --import "$BUILD/node_modules/tsx/dist/loader.mjs" \
  "$BUILD/scripts/project-memory.mjs" mcp "$authority" "$authority/reader"
```

Use `thoughtbox_search` to discover the session-specific catalog. In `thoughtbox_execute` try the following. The port accepts only model destinations with roles drawn from `read`, `report` and `coordinate`. Write operations in Code Mode require a stable `requestId`.

```js
async () => {
  const options = { audience: "project" }
  const results = await tb.memory.search({ ...options, terms: ["invoice"] })
  if (!results.items.length) return results
  return tb.memory.read({ ...options, ref: results.items[0].ref, encoding: "text" })
}
```

`capabilities` reports per-principal features. `describe` lists SQL relations. `sessions`, `turns`, `coverage`, `search`, `neighbors`, `select`, `sources` and `read` provide structured access. Results include a view, time and limitations. For paginated results repeat the same parameters and set `cursor` to `next`. Cursors and selections are principal-bound, limited to one minute and invalidated on deletion. Only the bounded excerpts in turn results are inline. Reopen the event for full evidence. Byte ranges are half-open and limited to 65,536 bytes. Text requires valid UTF-8 grapheme boundaries at both ends. Use base64 to read arbitrary binary spans. Metadata-only events cannot masquerade as empty files.

`query` admits one restricted SELECT over an authorized logical copy in a new in-memory Python SQLite process. Bind values with `?` and `bindings`. The worker checks both syntax and engine authorization, limits VM work, uses a scratch directory, and returns at most 50 rows and 16 KiB. It receives neither a database handle nor the credentials. The worker has no independent OS sandbox, so keep SQL disabled for untrusted callers. SQL, the graph and broad joins cap materialization at 2,000 events. The SQL copy also caps bytes at 4 MiB. Narrow SQL by `session` or split discovery by date or session. Session discovery and literal FTS can search beyond that window with up to 2,000 matches per request. `LIMIT` requires a narrower question. `investigate` performs bounded programmatic traversal up to depth two and 20 nodes. It explicitly returns partial coverage and never dispatches a model.

If the worker reaches its 500 ms wall deadline or SQLite interrupts execution at the 100 ms CPU budget, the broker returns `BUSY` with reason `QUERY_TIMEOUT`. It discards the output and makes no retry. The instruction cap returns `LIMIT`. Malformed or disallowed SQL returns `QUERY_REJECTED`. You can still use `sessions` and `read` after a timeout.

Search excerpts contain the first matching FTS phrase in its original spelling. The returned `range` covers at most 256 UTF-8 bytes in the admitted event. Both ends fall on grapheme boundaries. When even the matched phrase and its enclosing graphemes exceed this limit, `snippet` is null and the empty range points at the start. Reopen the reference for a wider span.

## What can enter history

The owner controls the [policy and grant schemas](../../src/memory/authority.ts). Every feature defaults off. `init` requires a new directory outside Git and a quota and retention interval. Actor, native host, session, child, source epoch and worktree identify a stream. There is no task prerequisite. Grants are bearer capabilities. Use one per role and destination. Do not give a model the owner's control directory or a trusted observer, executor, delivery, publisher, verifier or manager credential.

A cooperating launcher may invoke `node --import tsx scripts/project-memory.mjs observe HOME KEY` with one JSON callback on stdin. Bind an `observe` grant to the actual host, session, child and tree first. The adapter accepts `SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostCompact`, `Stop` and `SessionEnd` where the host provides them. It emits no hook decision. A missing grant, unsupported callback or failed intake cannot authorize edits. A native proposal and host result are separate observations. Neither proves an executed change. The adapter omits arguments, returned bodies, transcripts and wiki context. A mapped successful Read may register a possible dependency using `resources` and `coordinate`. This works without archiving. No observers are installed automatically.

A cooperating host can submit `capture` events for explicit denials, dispatches, gaps, timeouts, resets, inputs and responses. An independently trusted executor supplies `result` or `measurement`. Signed-in clients, unseen sessions, absent turn IDs, unknown outcomes, host assembly and private reasoning remain outside any completeness claim. No provider relay or automatic model injection is enabled.

Owner and project views use distinct databases, indexes, stream IDs, handles and graph projections. `capture`, `bodies` with `bodyKinds`, writer `formats`, `share` with `standing` and `shareKinds`, and `team` read access are separate choices. `private:true` withholds that event from automatic release. `release` requires its own role. An approved copy gets fresh identifiers and can link only to already released premises. Compatible retries reuse receipts. A shared write and its owner event commit in one multi-database rollback-journal transaction on a local filesystem. `withdraw` accepts a ref or source key. Deletion follows reverse dependencies, removes released copies, invalidates views and leaves suppression records outside the archive. Expiry is enforced at access and on `purge`. `rebuild` checks admitted bytes and reindexes. `rotate` retires old addresses. The authority refuses a stale archive snapshot. Restoring the authority itself, physical erasure across backups, migration between machines, hostile intake and secure key recovery require separate engineering. Body quota is not a disk quota. Treat every approved field, including identifiers and metadata, as possible disclosure.

Standing and manual releases derive the same project-local turn, step, action and call references for a given source stream. Project ordinals follow release order, including when the result arrives first. The action view joins the approved observations by identity. A private result stays outside that join. This change applies to new publications. No automatic backfill alters copies previously released without correlations.

## Producer, affected task and current wiki

Use `node --import tsx --test scripts/test-memory-service.mjs scripts/test-memory-wiki.mjs` after `pnpm build:wiki`. For the complete API examples and failure controls see the [two-party registry tests](../../src/memory/__tests__/registry.test.ts).

1. Enable `coordination` with an explicit `intervalMs` and `windowMs`. A manager calls `assign` with a task, owner, modules, expected generation, lease and optionally the Hub problem ID. The current owner calls `reference` with a family, property, basis and optional edition. An observed open is weaker than a verified input.
2. A producer with a permitted family calls `stageEdition`, `previewImpact`, then `publish` using the expected serial. Include `contact` to initiate the conversation in the affected task's channel. Publication proceeds without a reply. Missing contact produces a workspace notice. Read `inbox` and `channel` for reasons, routing, review, producer delay and replies. Use `reply` with the exact parent request to acknowledge it. A new question has its own timer. Only an explicit disposition resolves the review. A manager can record a ruling on a dispute.
3. While `serve` runs, `listen HOME KEY` emits immediate and repeated pings to an approved client. Polling `pings` is the cooperating host alternative. Reconnect after a restart. Missed intervals collapse. A socket write, a separately witnessed `received` event, a wiki read and a reply are distinct facts. Expired unanswered requests remain visible. A sender can retry with the same command ID. The timer requires an active listener or poller. The CLI sends no OS or external notifications.
4. Use `checkReferences` to reconcile registry serials independently, and `observeSource` with a trusted executor and approved path to check file drift. These are caller-driven. `resolve` previews exact transitive pins. `seal` freezes a manifest. `adopt` checks the active generation and parent without editing historical manifests. `attestConsumption` records an executor's matched digest. `verifyOutput` requires a different verifier, the approved artifact's current hash, the named suites and governance and impact declarations. `commitAcceptance` rechecks current state and rejects expired, changed or withdrawn proofs. This records a local acceptance only. The verifier must actually run its suites. There is no external deployment, automatic repinning or external atomic commit.
5. For an enrolled **disposable** project, `init HOME TREE --bind-wiki` also binds the existing project marker. With coordination on it creates a private `reviews-v1.json` pointer under the project's external state directory. Issue one current `coordinate` binding per host, session, child and tree. The hooks read addressed outstanding requests locally, independently of the optional archive. A new request forces another complete delivery for the affected module. Concurrent retries wait for the host boundary and current ledger. An acknowledgment before an attempt avoids only that message's reread. Acknowledging during an active hold cannot release it. Loss of the binding holds dependent writes. Unenrolled projects retain the ordinary wiki behavior.
6. A local test harness can run `node --import tsx scripts/memory-live.mjs bind HOME TREE HOST SESSION MODULE` after session start with a fresh temporary service directory and isolated `UNICOMPLEX_STATE_DIR`. Use `post HOME "Check unit scale"`, `read HOME` and `ack HOME` with the same script. This fixture generates test identities and stores temporary credentials. Do not use it as enrollment tooling.

`relay HOME KEY` explicitly drains that actor's pending public Hub operations to the enrolled loopback workspace. Bind both `workspace` and `hubAgent` and use the existing task assignment. The bridge checks ownership, uses stable command IDs and reads back posts from the affected channel. Impacts still require the ordinary Hub review. `import-page HOME KEY` takes `{"startAfter":0,"max":100}` and an optional witnessed `head`. A Hub grant needs `import`, `observe`, an origin and permitted event types in `controls`. The importer checks contiguous sequence and a leased checkpoint before admitting metadata. This is one explicit page, with no background synchronization. Ordinary Hub chat does not silently become a directed request. The local request protocol and the existing Hub impact path remain distinguishable.

## Grounding and experimental feedback

A cooperating host can send a proposal with the following body before dispatch. Record the executor outcome separately for the same action. Use `ground` with that proposal's handle to add a declaration later, and include `replaces` for a correction.

```json
{"kind":"proposal","action":"a1","targets":["src/invoice.ts"],
 "grounding":{"status":"cited","sources":[
   {"resource":"handbook/amount","revision":"v2","property":"units","target":"src/invoice.ts"}
 ]}}
```

The wiki resolver snapshots applicable modules and their mapping revision. `sources` accepts a `resource` or returned `module` identifier. Compare `actions`, `action_sources` and `module_links` in SQL. Opened, curated and cited links stay distinct. Missing grounding, `unknown` and `none` have different meanings. Supplied-census `score` is an opt-in BM25 experiment, with module lengths and revision tags provided by the operator. It cannot establish the completeness of an external corpus.

`report` accepts observations, claims, entities and relationships. Claims require a fact and falsifier. `state` rebuilds support from earlier cited events in the current binding. Repeated copies of one executor origin count once. A `challenge`, conflicting measurement, expired premise or change in active inputs suspends influence. Persistent vetoes prevent old claims reviving when a contradiction disappears. `suggest` can compare raw, shadow, one-slot, full and corroborated rankings with displacement in evidence and tool lanes. Raw order is the default. Full influence, each lane, the allowed tool catalog and bounded `packet` construction require explicit policy choices. Experiments cannot grant a tool. A delivery witness can record `exposure` stages. State-guided ranking and packets are disabled in wiki projects. No effectiveness or salience threshold has been established.

## Verification and release limits

| Specification | Executable evidence |
| --- | --- |
| History, storage, protocol and observable client events | `scripts/test-memory-client.mjs`, `test-memory-service.mjs` and `test-memory-recovery.mjs` cover fresh processes, model-port revocation, Unix socket recovery, writes killed before and after commit, repeat intake and an index beyond 2,000 events. |
| Grounding and feedback | `src/memory/__tests__/archive.test.ts` checks exact UTF-8 and binary ranges, denied content, stale restore, owner/project isolation, cursor lifetime, SQL denial, module mappings, corrections, origin collapse, vetoes and rank changes. |
| XREFs and behavior controls | `src/memory/__tests__/registry.test.ts` checks independent assignments, contact delays, missed changes, counterproposals, deadline and generation fences, altered output and the repository's celld reducer with lost-response retry. |
| Wiki integration | `scripts/test-memory-wiki.mjs` checks both callback sequences, held parallel attempts, reverse questions, reset, new guidance during a hold, malformed index, and standalone, bundled and mixed writer races. The internal [v1 package](../../packages/decision-wiki/README.md) starts at the pinned 321c669 source. Both distributions share the writer lock. The original dependency remains pinned for comparison. |

Run the following from the checkout. The memory command includes its 34 Vitest cases, also counted in the full suite. Local verification passed 15 process/client cases, 770 repository Vitest cases and nine plugin checks.

```sh
pnpm test:wiki
pnpm test:memory
pnpm check:types
pnpm check:lint
pnpm exec vitest run --maxWorkers=3
pnpm check:cycles
pnpm check:event-types
pnpm build
```

On Node 24, the following passed all 92 standalone tests outside the repository.

```sh
packed=$(mktemp -d)
npm pack ./packages/decision-wiki --pack-destination "$packed"
tar -xzf "$packed/decision-wiki-0.2.0.tgz" -C "$packed"
node --test "$packed"/package/test/*.test.ts
node "$packed/package/src/cli.ts" --help
```

The coordinator separately exercised signed-out native Claude Code and Codex with isolated profiles and a scripted provider during development. Both searched without prior handles, read three permitted observations, then saw only two after withdrawal. Old handles failed. Both exchanged a counterproposal and answer with roles reversed. The coordinator also observed complete active wiki context before a recovery file was written. Scripted responses test transport and ordering. They do not measure model judgment.

**Release remains withheld.** The [acceptance matrix](../research/project-memory/evaluation.md) still calls for independent threat and timing analysis, exhaustive failure schedules, regular-client behavior trials, separate-project adoption and rollback evidence. The local tests do not prove hostile-input containment, complete live capture, human approval quality, power-loss durability or comparative performance. No real enrollment, paid trial, background collector, promotion, or automatic steering is part of these checks. Stop listeners and revoke grants when ending a pilot. Preserve the current ledger and open obligations. Switch versions only between sessions using a single verified handler. Reissue all governing context and retain the previous release until a separately authorized adoption test passes.
