# Beacon independent review

**Grade — revise before rollout.** Keep the separate project ledger, outbox, permitted-only query snapshots, evidence references, explicit limitations and disabled steering. Hold shared state and any C or D rollout. The submitted state view lets a private objection change a public claim, keeps a purged claim and its copy active, and cannot protect an old reference from sequence reuse on restore. Fix identity, coverage, recovery and deletion before even a shared capture pilot. A disposable field-discovery phase remains sensible.

I verified the handoff against SHA-256 `22f43433f7a40d8ee4d8e411928d8fa5ed2c178f5535dda5ab6886afef0e37bd` for Beacon’s spec.md. The preregistration SHA-256 was `a9bfd747c7ac55ea975b361a982d0a8d062b52cf7733b0b8dc48c84bd30c4878`. The coordinator’s brief and handoff are `msg:mem-4b3c-brief-beacon-review` and `msg:mem-4b3c-handoff-beacon`. Source checks use main `8f95a1f` and enrollment changes in `01d74ce`. All database and ranker fixtures are synthetic. The live Hub checks concern this reviewer's own events. No live model, host plugin, multi-tenant service or proposed memory endpoint was exercised. The code in this folder consists of disposable experiments.

## Frozen challenges

| Challenge | Grade | Evidence and required change |
|---|---|---|
| 1. Identity and observation coverage | Gap | Sections 5–7 and 13 include unassigned project readers, default-private capture, local tokens and explicit limits on remote use. Bind enrollment to the configured authority, workspace, project, actor, host, native session and capture epoch. Record worktree and source revision as provenance. Define authenticated resume, rotate/revoke, child isolation, disabled or missing hooks, attempt versus result and unknown completion. |
| 2. Replay and convergence | Pass on the three tested commit boundaries, gap on coverage | Section 5’s receipt pattern recovered correctly in the WAL trial below. Section 13 starts at the current journal head. Appendix E1's coverage formula counts from zero. Persist the authorized import start, known prefix, holes, source epoch and comparable cut separately. |
| 3. Authorization and revocation | Fail | The §4 global view accepts private evidence into public state. Sections 6–7 provide a promising permitted-only text/SQL approach. Apply the same restriction before every graph step, invalidation, hint, count, rank and cache lookup. Close revocation races before releasing results. |
| 4. Retention and recovery | Fail | A tombstoned intermediary remains active. A backup predating deletion restores content and support. A cursor epoch alone leaves other addresses ambiguous. Introduce a recovery barrier and an independently durable deletion/revocation log. |
| 5. Reversal and feedback | Fail on stale dependencies, gap on causal testing | Section 8’s unmodified reserve helps. The paired test still showed harm, and §8 does not specify how the host supplies identical state or ranks allowed tools before inference. Keep D off. |
| 6. Wiki and impacts | Design separation passes, direct use unverified | Sections 8 and 14 explicitly separate permissions and receipts. Require direct tests with the full current governing record and on-disk evidence before activation. |

### 1. Enrollment and scope

At `01d74ce`, `plugins/unicomplex-impact/project.mjs` lines 23–42, 77–119, 178–227 use a common Git marker, an exact prior-root fallback, a private SQLite pointer and a (host, session ID) key. Existing enrollments keep their in-place WAL and impact cursor. Explicitly bound sessions and children skip the automatic join path. A legacy enrollment before first attachment can still be found by its old path. Require confirmation of the existing binding before a memory import or new state attachment when identity is ambiguous. A fresh clone gets no history without a deliberate attachment. Never borrow an impact cursor for historical memory.

The candidate correctly treats the local account as a trust boundary. Make local-only enforceable and reject remote operation until independent host principals and transport authorization exist. Define separate privileges for opening a session, reporting, ingesting a host observation, journal import, querying and purge. Prevent route choice or a model-supplied task string from proving a trusted observation or task membership. The current `src/hub/identity-resolver.ts` lines 43–49 and 94–118 cannot serve as remote memory authorization. The raw import path also needs its own membership and visibility checks. The normal journal membership check is in `src/celld/routed-handler.ts` lines 174–182, outside `transport.events`.

### 2. Replay under failure

- **Live Hub.** I read back my join, claim and intent from one-event windows at sequences 54, 56 and 58. A beyond-head empty page returned revision 0. One work change and its impacts share a revision according to `src/celld/worker/workspace-cell.ts` lines 195–226 and `src/celld/domain/reducer.ts` lines 619–625. The synthetic one-row revision pager lost both impacts, while the sequence pager returned all five rows. Beacon correctly selects journal sequence.
- **File-backed SQLite 3.45.3.** The crash probe used the submitted §4 DDL and a minimal independent single-item transcription of §5. I forced process exit once before COMMIT and twice after COMMIT before reply. The first retry inserted once. The latter two replayed the original records. Changed bytes produced a conflict. Integrity check passed. Central sequence 1,2,3 corresponded to source sequence 1,3,2. This is a narrow three-case probe. It does not certify the proposed 1,000-run acceptance test, concurrent Hub owners, disk loss or networked clients.
- **Coverage.** If import begins after sequence 58, receiving 59 and 60 is complete within the opted-in window. E1 line 526 reports 58 missing. Received 1,3 against a stale checkpoint of 2 reports complete despite the hole. These are defects in the sample formula. Production validation is unspecified. A client that forgets all entries through maximum received lost rows in five of six simulated three-item orders. For 1,3,2 the contiguous acknowledgment must progress 1,1,3. Reject a final checkpoint inconsistent with existing rows. Make an open session, unknown coverage, withheld content, missing hook, truncation, partial authorized selection or purge invalidate absence claims for affected questions. Never promise absence of uncaptured real events.
- **Commit protocol.** Use a savepoint per item or all-or-nothing batch semantics. The tested reference trigger rejected a less-visible target but left that item’s event and content in the open transaction until rollback. After a failed item do not commit partial rows or a forward acknowledgment. Persist import checkpoint and rows in one commit. Bound pending and quarantine queues, expose overload, fence concurrent restoring writers and measure replay under contention.

### 3. Decisive visibility counterexample

I executed the exact SQL schema block at lines 63–166 of the verified candidate, including its aborting trigger. A owns project-visible observation 1, reported belief 2 supporting 1, and reported copy 3 supporting 2. B adds a new **session-only** belief contradicting 2. A's authorized event and content projection is unchanged. Both of A's rows in `belief_state` switch from active to contested. Replacing the private contradiction with a private supersession changes 2 to superseded. The same graph with a public contradiction correctly contests both beliefs. A session-only claim referencing a different owner's private observation also passes the current trigger. This establishes a flaw in the supplied view, without claiming that an unimplemented HTTP endpoint leaked anything.

The trigger prevents project-to-session edges only. It cannot authorize all edge endpoints or scope a global recursive view. Construct the graph inside the reader's authorized snapshot at a fixed cut. Require readable endpoints at insertion and viewing, permit no private-to-other-private edge, and derive invalidations from the same graph. A private objection can affect its author’s private view. Shared state changes require admissible shared evidence. Recheck permission generation before a response leaves the worker. Use opaque scoped cursors and define whether activity counts themselves are public. A global head or raw gap already reveals hidden activity if that metadata is protected.

An independent two-tenant FTS5 test changed only six hidden rows and reversed which visible result ranked first. A permitted-only index kept both ranks and scores unchanged. This supports Beacon’s partitioning choice for search. Apply it to every derivative and ensure private search has an explicit path. For SQL, retain the bounded permission-filtered scratch copy. Enforce a true read-only statement policy at the engine, limit functions, CPU, memory, temp storage, output and concurrent children, and deny access to live files from query workers. A lexical statement prefix alone does not define read-only execution. No arbitrary-query execution was tested against any service.

### 4. Purge, supersession and restore

On the same three-row graph, purging 1 removes support as intended. Purging **2** removes its body but leaves both 2 and 3 active with one live root. Same-owner supersession of 2 leaves copy 3 active. The view counts reachable observations through dead intermediates. Restrict eligibility to authorized, present, nonrevoked nodes and valid support paths. Invalidate dependents or force revalidation when a required premise dies, even if the root survives. Count independent origins, excluding copies and recaptured retrievals. Never accept mere links as semantic confirmation.

The restore test used an earlier SQLite backup. Without an external deletion record, restoring it made a purged root available again. A separate restore reused sequence 4 for different bytes under the same §8 address `memory:project:4`. Bind all exact reads, links, cache keys and impact references to authority, project, ledger epoch and immutable object identity. Refuse stale or unavailable references. Before serving a restored file, reconcile deletion and authorization records newer than the backup, discard derived state, reject stale spools, invalidate prior cursors and verify independent epoch allocation. Include outboxes with seven-day acknowledged copies, in-flight workers, backups, WAL and derived text in the deletion policy. Record which previously delivered bytes cannot be withdrawn. A retained envelope may itself be sensitive. Minimize it before persistence.

### 5. Paired reversal test

E9 seeds each arm identically, but its early exit at lines 775–778 consumes different amounts of randomness by treatment. Later episodes need not be paired. Its guarded reserve also strips query bias even for self-steering, a limitation the author acknowledges. My independent variant precomputes every episode's corpus, causes and seven retrieval schedules before treatment. It reserves three results from the actual query, including self-steering. Zero-strength rank identity held on every schedule. I used the same 12 causes, 8 documents per cause, five results, weight 0.6, six post-reversal attempts and 2,000 synthetic episodes per condition. Intervals are approximate paired normal intervals over synthetic episodes only.

| Self-steering probability | Exogenous invalidation | C misses | Naive D misses | Guarded D misses | Guarded excess miss rate in percentage points, approximate 95% interval |
|---|---:|---:|---:|---:|---:|
| 0 | 0 | 518 | 1,840 | 774 | +12.80 [11.34, 14.26] |
| 0 | 0.7 | 518 | 925 | 597 | +3.95 [3.10, 4.80] |
| 0.5 | 0 | 807 | 1,907 | 1,105 | +14.90 [13.34, 16.46] |
| 0.5 | 0.7 | 609 | 945 | 694 | +4.25 [3.37, 5.13] |
| 1 | 0 | 1,840 | 2,000 | 1,994 | +7.70 [6.53, 8.87] |
| 1 | 0.7 | 925 | 976 | 975 | +2.50 [1.82, 3.18] |

With zero self-steering C found the pre-reversal cause 715 times and guarded D did so 2,000 times. A good initial hit rate masks delayed recovery. Exogenous invalidation is an input to this simulation. It says nothing about whether agents discover contradictions, execute the correct action or save money. The preliminary toy fixture separately demonstrated stale boosts hiding a contradiction and a recovery tool, with both rescued by an unconditioned slot.

Before D, define who creates state updates, their exact evidence cut, when the next request uses them, and how tools are suggested without altering eligibility. The current §8 pseudocode lacks a tool scoring function, deterministic tie rules, host delivery mechanism and verifiable actor-to-task binding. Freeze C and D at identical pre-treatment evidence, model, injected state, prompt, tool catalog and budgets. Log rank changes for retrieval and discovery separately. Isolate trial histories and blind scorers. Pair at common checkpoints and evaluate whole trajectories separately. Include A and B, the stated six behavioral metrics, unsupported state, source attribution, real reversal deadlines and paired task-level uncertainty. Define sample size and adjudication before exposure. Keep the §15 release criteria provisional and require explicit safety vetoes and an independent D kill switch. A richer graph may remain disposable.

### 6. Wiki and impacts

The proposed hooks do not grant permissions. In fresh Claude Code and Codex sessions, repeat the direct-use workflow with memory disabled, healthy, stalled, full and containing a fabricated receipt. Compare complete records including globals and overlapping modules, rationale and reversal conditions, held parallel first writes and deletion, multipart delivery, replacement before retry, separate agents, compaction, observed client boundaries, disk and saved decisions. Verify the affected agent receives the impact, discusses it in the target channel and acknowledges it independently. No advisory citation can release an edit. This phase did not run these clients.

## Additional check requested after preregistration — immutable contract pins

**Gap.** Beacon §8 uses exact event references as change subscriptions. In an in-memory run of the actual main celld reducer, an unexpired subscriber to `contract:api@1` received zero impacts for publication of `contract:api@2`. Adding `contract:api` on each side yielded one advisory, with the original intent generation unchanged. Blocking prevented completion only until acknowledgment. The reducer then accepted completion still citing v1. Expiry suppressed notification. Event replay matched the resulting state. This is current matching behavior, not a pinning facility.

Resolve once to an immutable run manifest containing authority, project, execution ID distinct from enrollment, contract family, exact version, digest and immutable locator. Persist it before consumers start, bind all agents and restarts to it, and validate each use and output against it. Publish v2 alongside v1 and announce the stable family plus affected exact references. A v1 run continues using v1 while authorized and supported. A missing, withdrawn or unverifiable pin stops the dependent step. Explicit migration creates a successor run with its own manifest and lineage. Recheck at resume and before irreversible actions because notifications can be missed. No acknowledgment advances a pin. Current Wiki requirements and safety revocations remain live.

## Reproduction

Use the assigned baseline worktree as the current working directory. Replace the paths with the corresponding saved fixtures if moved. Python used SQLite 3.45.3 and Node was v26.5.1. No installation, services or credentialed clients are required.

```sh
out=docs/research/project-memory/evidence//beacon-review
spec=docs/research/project-memory/evidence//beacon/spec.md
python3 "$out/baseline.py"
python3 "$out/schema-probe.py" "$spec"
python3 "$out/crash-probe.py" "$spec"
node "$out/paired.mjs"
node "$out/pin-probe.mjs"
```

The matching JSON files preserve the observations. The crash fixture uses a disposable directory under its own output folder. The pin probe redirects only TypeScript extension resolution for the original reducer's local imports. It also reproduced all six E8 scope comparisons. No product files were modified.
