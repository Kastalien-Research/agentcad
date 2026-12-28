# What grounded this action?

[Overview](README.md) · [History](storage.md) · [Query interface](protocol.md#4-an-inspectable-sql-surface) · [Working beliefs](feedback.md#working-beliefs-and-verified-constraints) · [Change notices](contracts.md#who-needs-to-know)

A worker changes how the deployment controller retries a failed job. The worker read a platform handbook, relied on a particular sentence in the Kubernetes Jobs reference, and ran a local test. A successor needs to distinguish **what the worker opened**, **what it says guided the change**, and **what the test established**. Each is useful evidence for a different question.

The design calls for a resource field on actions, addressable modules, and lookup in both directions. The field names, SQL and scoring examples below are proposals. No wiki changes or deployment are involved.

## What the agent records

Attach a required `grounding` field to each intentional project action. The agent identifies the resources that informed the action. The host supplies the authenticated actor, action identity, task if any, run, worktree, target paths, mapped modules and observed outcomes. The field records pointers and the property used. It requires no transcript of the agent’s reasoning.

```json
{
  "actionRef": "act-42",
  "grounding": {
    "status": "cited",
    "sources": [
      {
        "resource": "k8s/jobs",
        "revision": "edition-7",
        "locator": "backoffLimit",
        "property": "failed job retry limit",
        "target": "src/controller/retry.ts"
      }
    ]
  }
}
```

These are fictional identifiers. A resource can be a versioned document, decision, issue, contract, test result, prior action or exact event span. Resolve a stable resource family separately from its immutable edition and optional field, section or byte range. Keep the declared pointer even if the broker cannot verify the edition, subject to access rules. Display an unresolved pointer as such. Never relink it to today’s content.

1. **At proposal.** Bind the declaration to the logical action before dispatch. A caller can reuse a named, immutable source set by reference. Include additions or exclusions per action. Apply each source only to its named targets. If the agent cannot allocate it among multiple targets, keep an action-level citation and ask for clarification when relevant. Never infer a cross-product of sources and files.
2. **At execution.** Independently record the attempt, denial, error, observed execution and verified result as available. Transport retries retain the same action identity. Separate intentional retries can cite the same resource. The record of an attempted change remains searchable even if no file changed.
3. **When incomplete.** `cited` needs at least one pointer. `none` means the agent declares no external resource. `unknown` means it cannot identify one. A missing field is a reporting defect, distinct from either answer. Preserve the action as `unreported` when the host observes it anyway. A native integration should request the missing field. An observer must never invent it, lose the event, or silently backfill it from browsing history. Passive observations and host events do not require declarations. Coverage reports must count missing declarations independently of whether the work succeeded. The field by itself introduces no approval gate.
4. **On correction.** Append a replacement pointing to the old declaration. Retain the original as history while permitted, update both lookup directions, retire derived suggestions and recheck affected work. A new declaration cannot rewrite the executor’s receipt.

A citation is an agent assertion. A receipt for reading a document is separate. The combination is stronger evidence of use but cannot establish that a conclusion is correct. An independently witnessed contract consumption, the verifier and the governing wiki retain their existing authority.

## Resolve the module once

Use the editing worktree’s [Decision Wiki resolution](../../reference/decision-wiki.md#project-files). The current [module configuration](https://github.com/Kastalien-Research/decision-wiki/blob/427934cd38e64e77b276dd8cc469e711d4430a0f/.claude/decision-wiki.json) names modules and path patterns. The [ledger schema](https://github.com/Kastalien-Research/decision-wiki/blob/427934cd38e64e77b276dd8cc469e711d4430a0f/docs/wiki/SCHEMA.md) connects decisions, modules, evidence and supersession. Use these as addresses. Keep resource links in an independent projection over admitted events.

- Bind the module name to project, worktree snapshot, wiki identity and mapping revision. Record every match for a target, including overlapping modules, regardless of the Stop flag. One action on two matching files counts once per module and resource. Preserve all mandatory deliveries independently.
- Retain the original mapping through a rename or split. Require an explicit, versioned correspondence to transfer old evidence to a new module. Unknown membership stays unmapped. A module-free project still gets its event history and resource references.
- An authorized maintainer can explicitly associate documents and modules even before an action occurs. Store one versioned relation and index it both ways. Distinguish curated links, agent citations, observed reads, verified consumption and suggested associations. A global decision or wiki injection cannot turn every resource on the page into a citation.
- The wiki remains local. A resource name, path, usage count or topic can itself be sensitive. Compute projections and statistics inside the permitted audience. Export only approved identities and evidence. A viewer must never learn that a restricted citation exists through a change in rank.

## Query in either direction

The proposed `action_sources` view joins the current effective declaration with its module resolution. Keep the declaration event and outcomes available separately. A curated association has its own author and source record in `module_links`. A derived suggestion can point to these records but can never supply one of them.

**Which sources did agents cite for this module?**

```sql
SELECT resource_ref, revision_ref, action_ref, property, result
FROM action_sources
WHERE module_ref = ? AND relation = ?
ORDER BY resource_ref, revision_ref, action_ref
LIMIT 25
```

**Which work cited this resource across editions?**

```sql
SELECT module_ref, action_ref, revision_ref, property, result
FROM action_sources
WHERE resource_ref = ? AND relation = ?
ORDER BY module_ref, action_ref, revision_ref
LIMIT 25
```

Bind `controller@map7` or `k8s/jobs` respectively and `cited` for the relation. Both queries return `act-42` for the example. A resource-first lookup can also find unresolved module targets. Keep target-specific evidence on the declaration for inspection. The projection groups duplicate paths for the same action, module, resource, edition, locator, property and relation. Return stable cursor ties using an opaque row key. The examples are first pages. Scores require a complete permitted population or an explicit partial result with ranking disabled.

The affected task’s current owner can differ from the actor who made the change. Resolve ownership through the [XREF registry](contracts.md#integration-without-rewriting-coordination). A permitted document opening can already justify a possible-match ping. Declared use strengthens the explanation. A topic score can suggest where to investigate, but cannot erase, delay or fabricate a notification obligation. A required new binding goes through the existing version check. A casual opening does not silently add a contract to a sealed run.

## A BM25 experiment

Ask “Which modules would I inspect first for Kubernetes work?” Treat each module as a document. Give a topic one occurrence per **distinct grounded resource family** carrying that tag in that module. A topic can also be a controlled resource category. For a specific document, use the exact reverse lookup first.

This borrows [BM25’s saturation and partial length adjustment](https://nlp.stanford.edu/IR-book/html/htmledition/okapi-bm25-a-non-binary-model-1.html) and [Lucene’s positive inverse document frequency](https://lucene.apache.org/core/9_12_1/core/org/apache/lucene/search/similarities/BM25Similarity.html). Source lines replace document length and distinct cited resources replace word occurrences. The ordinary SQLite search still ranks text. This proposed score ranks modules for a topic.

**Choose what to count.** The first experiment measures what agents cite while acting. Repeat it separately on curated module links to see what the project’s maintainers associate with the module. A link entered from either end has one identity. Never add the forward and reverse rows as two votes. Do not feed a score, recommendation or auto-injected citation back into its own inputs. Record whether a later citation followed a suggestion. Use a frozen pre-suggestion window or a separate untreated sample when evaluating the score.

**Freeze the comparison.** Choose one authorized project view, source snapshot, module mapping, tag dictionary, action window and coverage cut. Use modules with measured positive size and complete declared coverage for the selected population, including measured modules with zero citations. Report authorized exclusions and missing declarations. Distinguish a genuinely empty source set from a missing declaration. Unknown module size, including a missing snapshot, cannot be replaced by one line. If a required count or mapping is unknown, retain raw lookups and label the score unavailable. Never equate missing data with zero use.

| Symbol | Counting rule for this trial |
|---|---|
| `L` | Nonblank physical lines in distinct tracked source files matched by this module at the snapshot. Use a versioned file list excluding generated, vendored, binary and documentation files. Count an overlapping file once in each matching module. |
| `D` | Distinct resolved resource families cited for observed, executed work in the module. Include an executed test that failed. Exclude a denied proposal, a mere open, a page injection and inferred links. |
| `f` | Families in `D` with the queried topic in the approved mapping for the cited edition. Count one per topic per family, even across repeated actions, mirrors with known aliases and revisions. Show unclassified families separately. |
| `N`, `df` | Number of modules in the comparison and number with positive `f` for this topic. Compute the arithmetic mean `avgL` over the same modules. |

For one topic, use natural logarithms and the following positive score. For several distinct query topics sum their contributions. Start with `k1 = 1.2` and `b = 0.75` for illustration. A missing topic contributes zero. An empty comparison yields no ranking.

```text
idf   = ln(1 + (N - df + 0.5) / (df + 0.5))
score = idf * (k1 + 1) * f / (f + k1 * (1 - b + b * L / avgL))
```

Repeated supporting documents have diminishing influence. A common tag contributes less than a rare tag across a multi-topic query. For a **single** topic, every candidate has the same IDF factor. It cannot change their order. Return the full counts and matching citations with the score. Break ties by stable module ID.

### The Kubernetes example

In this synthetic example all resources are classified. The other four modules have 1,200, 900, 1,500 and 1,800 lines, with 8, 7, 9 and 14 cited families respectively and no Kubernetes references. Thus `N = 8`, `df = 4`, `avgL = 38,250.375` and `idf = ln(2)`.

| Module | Lines | Kubernetes / all | Topic share | All families per 1,000 lines | Score |
|---|---:|---:|---:|---:|---:|
| Controller | 300 | 12 / 12 | 100% | 40 | 1.487 |
| Platform | 300,000 | 12 / 12 | 100% | 0.04 | 0.945 |
| Gateway | 300 | 12 / 60 | 20% | 200 | 1.487 |
| Shim | 3 | 1 / 1 | 100% | 333.33 | 1.173 |

**Where should I look?** The controller and the platform cite the same twelve resources. The controller spans four files totaling 300 lines. Its raw citation density is 1,000 times higher. Partial normalization makes it more prominent without multiplying its rank score by 1,000.

**What is the module about?** The controller and gateway tie on the single-topic score. The controller concentrates all twelve citations on Kubernetes. The gateway cites forty-eight other families. Report `f / D` alongside its denominator and tag coverage. With no citations, share is unknown. A topic association describes the evidence that workers cited. It cannot establish the purpose of every line of code.

**Can a tiny module win?** The shim outranks the platform on one citation. At `b = 0.5` the platform scores 1.057 and the shim 0.953, reversing their order. At `b = 0` the three twelve-hit modules tie. A large module also changes the mean for its neighbors. Keep these effects visible. One observation is thin evidence even with a high ratio.

### What would justify using this score?

Compare exact or curated links, raw distinct counts, topic share, density, ordinary BM25 over citation tags using `D` for length, and the proposed line adjustment. Also compare a combination with share on development data only. Freeze the method before testing on other projects. Build from earlier actions and predict which modules later independent inspection shows a change affected. Include large modules, tiny wrappers, renames, broad platform documents, overlapping globs and projects with sparse citations.

Measure affected modules found in the first few suggestions at fixed review effort, missed owners, false leads, time to the first useful check and changes in those measures across size bands. Keep known recipients on their existing route throughout. Require an advantage over simple counts on unseen work before recommending ranked suggestions. Keep the unranked links if it fails. A search result cannot be its own ground truth. This experiment makes no choice about organizational salience.
