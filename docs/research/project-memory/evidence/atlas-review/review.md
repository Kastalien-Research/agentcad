# Atlas verification: revise before implementation

**Verdict: revise.** The recorder-first plan is sound, and I would keep it. As written, though, a retracted record can become readable again after a backup restore, and replicas can then stop converging. The feedback ranker also fails on a realistic version of its own worked example. Fix defects 1–4 before building storage, and defect 5 before running any C versus D experiment.

This answers handoff `msg:mem-4b3c-handoff-atlas`, candidate SHA-256 prefix `c35c741a934e`. The coordinator verified the hash; I did not recompute it.

**What I tested.** I ran the written schema and formula on synthetic rows, using in-memory SQLite 3.51.0 and plain JavaScript. No Atlas implementation exists to test. I did not exercise live clients, network sync, power loss or model behavior.

## Defects reproduced

### 1. A retracted record returns after a restore, and the peer diverges

`deny` is keyed by `event_uuid`, but event IDs are random and minted at import. The spec also rotates the writer after a restore and makes `source_key` unique.

| Step | State |
| --- | --- |
| Import Hub events h6 and h7 | `w1:1=u1`, `w1:2=u2`, copied to the peer |
| Retract h7 | `deny(u2)` on both devices, body deleted |
| Restore a backup taken after h6, keep the deny ledger, rotate to `w2` | Import offset is back at h6 |
| Re-import h7 | `w2:1=u9`, `source_key='hub:h7'` |

- **On the restored device:** `u9` returned the body `RETIRED`, because `deny(u2)` does not match it.
- **On the peer:** the insert failed with `UNIQUE constraint failed: receipt.source_key`. The peer accepted 0 rows and its `w2` prefix stayed at 0.

This needs only one device following the documented restore procedure. Two importers active during a partition would hit the same constraint. The spec calls for a "deterministic designated importer" but defines no lease or fencing.

**Remedy.** Key suppression by stable source identity as well as event ID, and check it before minting an ID. Accept a repeated source under a new writer as a body-less alias receipt. In a rerun with those changes, 0 retired rows were readable and the `w2` prefix advanced to 1.

### 2. A retraction leaves a permanent replication hole

I installed `deny(u2)` first, then delivered `w1:1` and `w1:3`. The contiguous prefix stayed at 1. `deny` has no writer or sequence column, so the receiver cannot tell that the hole was retracted. It would keep requesting a body the sender must not send.

The candidate's deletion-first probe does not appear to cover this, since its description has all five records eventually delivered.

**Remedy.** Retractions should carry writer, sequence, event ID and source identity, and install a body-less receipt. Adding that receipt moved the prefix to 3.

### 3. A policy change turns an honest retry into a conflict

1. Commit a result under policy 5 as `{exit:1,status:401,target:src/a}`, then lose the ACK.
2. Policy 6 removes `target`.
3. The retry has the same `source_key` but a different digest.

Under the stated rule, that quarantines the stream. Replaying the older envelope unchanged would avoid the conflict but could store a field policy 6 forbids.

**Remedy.** Look up `source_key` first and return the original receipt if it exists. Otherwise, sanitize again under the current policy. Compare digests only within one policy and redaction version.

### 4. Deleted text survives in the search index

After an ordinary FTS5 delete, `MATCH` returned 0 rows, but the retired token remained in 2 rows of the index's `_data` table. Running `optimize`, or enabling FTS5's `secure-delete` option before the delete, left 0. The purge list covers WAL, snapshots and backups but not index segments.

**Remedy.** Require FTS5 `secure-delete` or a full index rebuild. Test by scanning raw bytes, not by searching.

### 5. The ranker cannot surface what the raw query missed

The motivating case is a `401` whose cause is recorded in different words. I indexed eleven records containing `401`, plus one reading `header forwarded false proxy probe`. The raw query was `401`, the state query was `forwarded`, and α was 0.25.

**The forwarding record ranked 12th of 12, outside the eight visible slots.** The formula explains why:

- A top state-only hit scores 0.25/5 = 0.05, the same as raw rank 11, and loses the tie.
- It is visible only when the raw query has seven or fewer hits.
- With three claims sharing the weight and 20 raw hits, it falls to 21st.
- If the top raw hit has no state match, a record at raw rank 4 or lower cannot reach first place.

The reported 8/8 is therefore a product of the two-candidate fixture, where the right answer is never below raw rank 2.

The opposite problem affects tools. If the raw query matches no tool, state hits make up the whole ranked list, so α does not cap their influence.

**Remedy.** Reserve one or two labelled slots for state-only evidence. A six-raw, two-state allocation made the forwarding record visible. When tools have no raw matches, show the unranked catalog beside the suggestion. Rerun the fixture with at least 20 distractors.

### 6. Lost calls can be invisible

Sequence numbers are assigned at acceptance. I submitted calls 1 and 3 and lost call 2 beforehand. The stored sequences were 1 and 2, with no gap. A lost result leaves an open call, but a lost attempt-and-result pair leaves nothing. The opening promise that agents can "see which observations are missing" is too strong.

**Remedy.** Promise only *known* gaps. Where a host supplies its own ordinal or turn call count, store and reconcile it.

### 7. Redaction needs a rule for chunk boundaries

The source key includes a chunk ordinal, but the spec does not say whether redaction runs before chunking. A pattern redactor caught a synthetic secret in whole text and missed it when the text was split at byte 24. Reassembly then exposed it. This tests a permitted implementation, not a stated one.

**Remedy.** Redact the full bounded value before chunking, and reject values too large to scan whole.

## Contradictions and unsupported assumptions

- **Compaction.** Active state defaults to one context epoch, and compaction increments the epoch. Yet state is also rebuilt after compaction, and the main metric is the first action afterward. Define which claims survive. The limit of six requests or 15 minutes also means feedback will rarely help a later session, so the cross-session benefit comes from the archive.
- **Uncommitted edits.** Invalidation depends on `revision`, which is undefined for a dirty worktree. If it means the Git commit, an agent can fix the proxy without committing and keep a stale claim at full weight. The candidate's own table scores that condition 0/8 for D against 2/8 for C. Include a digest of relevant uncommitted content.
- **Circular support.** In the worked trace, the diagnostic that prompted the claim can also mark it supported. Require a later observation that is not among the claim's cited evidence. A missing header also does not prove it caused the `401`.
- **Acceptance gates.** At 20% discordant pairs, an observed five-point gain needs about 304 pairs for its 95% lower bound to clear zero. With 20 reversal pairs, one net loss is five points. A ranker with no true effect would fail that gate about 40% of the time. Use a non-inferiority margin with a sized subgroup.
- **Default usefulness.** Tool names, paths and exit codes are safe defaults but closer to telemetry than the faithful record the owner wants. Measure how often they answer real questions before claiming that benefit.

## Source checks

Most cited seams match the baseline. I did not check the `server-factory.ts` citations or the exact line ranges given for the renamed `project.mjs`. Four findings affect the design:

1. **Hub membership cannot be revoked on celld.** The operation list (`src/celld/contracts.ts:130–163`) and reducer (`src/celld/domain/reducer.ts:135–181`) support joining but not removal. A new member can read the journal from the beginning (`src/celld/routed-handler.ts:174–191`). "Stop on lost membership" therefore has no trigger today, and team revocation needs a separate authority.
2. **Compaction signals differ by client.** Codex uses `PostCompact`, and its project-join matcher omits compaction. Claude Code's configuration has no `PostCompact` entry and an unfiltered `SessionStart`. Neither configures an individual tool-result or session-end hook. Each client needs its own epoch adapter and test.
3. **Decision Wiki delivery has no signal for Atlas to read.** The spec suppresses memory during delivery, but `wiki.mjs` only prints its decision to the host. Without a defined read-only signal, Atlas cannot know when to stay quiet. Held first edits would also appear as attempts with unknown outcomes. Until a signal exists, disable automatic injection in wiki-enabled projects.
4. **Child detection is broad.** `project.mjs:135` skips a session with either `agent_id` or `agent_type`. If a client sets `agent_type` on a top-level session, reusing this rule would drop a solo agent's history. Test that case.

## Required adjustments, in order

1. Replace `deny(event_uuid)` with suppression by source identity, writer position and event ID. Add body-less and alias receipts.
2. Add importer leases with fencing, and test restore, re-import and peer sync as one scenario.
3. Specify retry behavior across policy versions, redaction before chunking, and physical index deletion.
4. Limit the completeness claim to known gaps.
5. Define claim survival across compaction and invalidation for uncommitted changes.
6. Add the Decision Wiki signal, or keep injection off where the wiki is active.
7. Redesign and retest ranking before spending on model trials.

## Strengths to keep

- Local recording works without a Hub, a task or team membership.
- Raw evidence stays separate from interpretation, and claims cannot grant authority.
- Each audience has its own search index. The BM25 leakage probe is a strong reason for this.
- Receipt, event, index and outbox commit atomically.
- Raw search bypasses feedback, and the ranker is off by default.
- C and D receive identical state packets, which isolates the right question.
- The design states that no receipt, summary or teammate can unlock a D-0010 edit.

## Limits of this review

The simulations show that the written contracts permit these failures. They do not show how often the failures would occur, or whether feedback helps a real model. The remedies passed only the small cases described here.

My channel result, advisory change record and resolved status were read back successfully, and no impacts targeted me. That empty list is weak evidence: scope matching compares path segments literally, so my assigned `src/**` scopes would not match a change under `src/celld`.

I changed no repository files and made no commits.
