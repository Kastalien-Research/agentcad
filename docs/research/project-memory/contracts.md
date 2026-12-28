# Which contract did the agent build against?

[Design overview](README.md) · [Storage](storage.md) · [Feedback](feedback.md) · [Test results](evidence/README.md)

**Proposed default. Freeze the inputs to a run. Keep watching the source.** A publisher can release another revision during a run. The working team sees the change, can compare it, and can leave its run alone, issue a successor or stop. The original manifest stays reproducible. An owner can withdraw permission to use a revision at any time.

A contract is any independently governed input a consumer relies on. Examples include a JSON schema plus error behavior, a pricing rule plus its units, a coordinate datum, or the assumption that a tool returns sorted results. A belief about a contract has no power to change it.

## In AutoCAD

| Mechanism | Documented behavior | Useful precedent |
|---|---|---|
| Ordinary DWG external reference (xref) | [Attach](https://help.autodesk.com/cloudhelp/2026/ENU/AutoCAD-Core/files/GUID-A987D2FF-45BD-474E-99C1-E6316A42F667.htm) links a drawing. Opening the host brings in the currently saved reference. During work AutoCAD [checks for changes and can prompt for reload](https://help.autodesk.com/cloudhelp/2026/ENU/AutoCAD-Core/files/GUID-3DE106E0-95E7-493C-9C03-8EA2BB6FA90C.htm). [Xref Compare](https://help.autodesk.com/view/ACD/2027/ENU/?guid=GUID-94951E33-4FDB-460E-9732-9186CCFDA53F) exposes differences. | Separate what is loaded from what is available. An open drawing can be out of date. Reopening an ordinary drawing can change its inputs. |
| [Bind for archive](https://help.autodesk.com/view/ACD/2026/ENU/?guid=GUID-1BC15FC3-D900-4293-B210-BFC3B9C088BC) | Incorporates a reference into the drawing, ending the live link. [eTransmit](https://help.autodesk.com/view/ACD/2026/ENU/?guid=GUID-C32FA153-88D6-41D9-B868-0DFF59509CD2) can package the drawing with its dependencies. | Capture an exact set for a handoff. Packaging alone does not make the files immutable. |
| [Civil 3D data references](https://help.autodesk.com/view/CIV3D/2026/ENU/index.html?guid=GUID-B079A088-6594-4095-A50B-7A8FC5770C5C) | Opening synchronizes. During work an outdated reference is flagged and can be synchronized. | Signal at the affected dependency. |
| [Autodesk Vault revisions](https://help.autodesk.com/cloudhelp/2026/ENU/Vault-General/files/GUID-1FAD3749-175C-485F-A09E-41EA5D41E5CA.htm) | A revision can contain multiple saved versions. A reference can stay on an old revision when a new one is created, yet absorb edits within the old revision. Lifecycle and released-version preference affect selection. | A label like revision B is insufficient for exact replay. Pin the actual version and content. |
| [Design Collaboration packages](https://help.autodesk.com/cloudhelp/ENU/Collab-Timeline/files/Design_Collab_Packages.html) | Teams can share, inspect and then consume a package. | Publishing and consuming are separate actions. |

The latter three are related Autodesk workflows. Plain AutoCAD xrefs do not supply a run manifest. An agent that silently loads new inputs on resume makes an earlier experiment hard to reproduce. Borrow change awareness and explicit consumption, with stricter resume behavior. This comparison is based on Autodesk documentation.

## What the existing Hub can prove

The [celld reducer](../../../src/celld/domain/reducer.ts) compares exact contract strings across other agents’ unexpired intents. The comparison spans team run labels. Paths match at segment boundaries, including ancestors and descendants. Use `src` for a tree. `src/**` is literal. The current `expectedRevision` protects a workspace mutation, `intentGeneration` versions one agent's declaration for one problem, and `sequence` locates a journal event. None identifies a contract version. The plugin can reuse `teamRunId` across sessions of an enrollment.

We executed the [pinned reducer](lab/hub-contract.mjs) with disjoint file scopes, replayed every accepted event, and checked saved output. [Results](lab/hub-contract.json)

| Consumer declares | Writer reports | Impacts | Outcome |
|---|---|---:|---|
| `price@1` | `price@2` | 0 | A version-only key missed its consumer. |
| `price` and `price@1` | `price` and `price@2` | 1 | Blocking survived a new intent generation. After acknowledgment, the reducer accepted output still citing v1. |
| `price`, expired lease | `price` | 0 | A resumed consumer must reconcile independently. |
| `price`, same actor | `price` | 0 | The writer must check its own dependencies. |

An acknowledgment answers a coordination question. A verifier must separately establish the artifact’s compatibility and eligibility for release.

## Objects and authority

Use an append-only contract registry with one transaction authority per project. Start with a local owner-controlled registry, then add a service only where authenticated cross-device coordination is available. Keep these records independent of the searchable archive’s retention policy. A retained run must have an approved retention basis for its exact contract bytes. When that becomes impossible, label it unreplayable.

| Object | Identity and required contents |
|---|---|
| Family | Permanent, namespaced `familyId`, project, owner principal, authorized publishers, scope, compatibility policy and required verifier suite. No renaming by path. Preserve aliases explicitly. |
| Edition | `editionId`, family, parents, media type, format version, immutable admitted artifact digest, byte length, immutable locator, dependencies pinned to other editions, compatibility claims and test vectors. Every change creates another edition. |
| Publication | `publicationId`, family, track, exact edition, predecessor publication, issuer, monotonically increasing family serial, reason, release state and authoritative time. A compare-and-set on the old track head prevents silent overwrites. |
| Manifest | `runId`, project, source and worktree identities, root requests, resolved dependency closure, registry snapshot, parents, conflict resolutions, verifier version, policy receipt and canonical digest. Never modify an existing manifest. |
| Consumption | `runId`, actor, task, worktree, attempt, edition, observed digest, delivery receipt, scope and time. Keep non-delivery explicit. |
| Acceptance | Output digest, manifest digest, actual dependency reads, verification reports, release target, current authority check, outstanding impacts and decision evidence. Immutable historical observation plus separate current eligibility. |

Publishers manage the source. A run owner can choose among permitted publications. A verifier confirms compatibility. A later owner decision can change release eligibility. An agent writing an event, a majority of agents, and a derived belief cannot perform any of those roles by implication. Local mode assumes a trusted owner or explicitly delegated authority.

Pin exact bytes of the interface, behavior, units, error cases, configuration and executable compatibility checks that matter. A repo reference includes object identity, commit, relative path and digest. A dirty tree needs an approved immutable snapshot of relevant tracked and untracked inputs or it cannot claim exact replay. Never import the whole checkout, secrets or host settings. For live API effects, pin the expected protocol and recorded observation. Require a compatible endpoint handshake on use. Replaying a receipt cannot reproduce a changing external service.

### Wire example

```json
{
  "format": "uc.run/1",
  "runId": "r7",
  "parents": [],
  "project": "demo",
  "registryCut": 91,
  "root": ["contract:demo:invoice"],
  "pins": [
    {"family":"contract:demo:invoice","edition":"i4","publication":"p90","depends":["currency2"],"digest":"sha256:<invoice-bytes>"},
    {"family":"contract:demo:currency","edition":"currency2","publication":"p78","depends":[],"digest":"sha256:<units-bytes>"}
  ],
  "source": {"tree":"<snapshot-id>"},
  "checks": "invoice-conformance/3",
  "policyReceipt": "permit7"
}
```

This is an abbreviated fixture with placeholder digests. Production manifests use a versioned canonical representation, sorted families and dependency edges, normalized identifiers, no duplicate keys, integer times and an external digest of the canonical bytes. Hash raw edition bytes separately. Compare both identity and digest. A digest establishes equality only. Validate issuer, publication status, project and access at the registry.

## Start, use, change, release

1. **Resolve.** In one registry read snapshot resolve each explicit edition or owner-approved track head. Resolve transitive dependencies to exact editions. Reject unknown formats, duplicate families with different pins, cycles, missing artifacts, unresolved aliases and unsupported combinations. Package an intentional cycle as one composite edition. V1 permits one edition per family per run. A migration adapter must be a named, tested contract with its own explicit input and output families.
2. **Seal.** Stage immutable artifacts and verify lengths and digests before publishing pointers. At commit, compare expected head serials for track selections and current authority for all selections. On a race, retry from a fresh snapshot or return `HEAD_MOVED`. Create a new run, manifest and dependency index atomically. Reuse the same idempotency key for transport ambiguity. Never reuse it to choose different pins. A failed seal exposes no run. Garbage-collect unreferenced staging objects.
3. **Deliver.** Every participant gets the same manifest digest and its needed edition bytes. Check against the authoritative registry and record actual loaded versions before dependent work. Unknown digest, missing dependency or mixed manifest means hold the affected action. For newly discovered dependencies, stop that portion and create a successor. Resume uses the original pins. A fork may keep identical inputs under a new child run. Read current permissions and governing decisions on resume.
4. **Observe.** A publisher adds an edition, runs compatibility checks and explicitly publishes it. Save publication, change classification and notification outbox together. Deliver via `recordWorkChange` with stable family references, scoped paths, summary and publication locator. Keep content out of broad Hub events. Use an authorized relay with a durable identity, fresh command IDs per logical change and stable retries. A lost notice cannot change pins. Poll authoritative status on resume, before sensitive use and at release.
5. **Compare.** Present loaded and available IDs, content diff, changed assumptions and tests, affected readers and outputs, and compatibility in both producer/consumer directions. Re-run the current suite against the actual candidate artifacts. A label like “minor” has no effect without evidence. Unknown compatibility defaults to review. Preserve links to tested pairs and report scope.
6. **Decide.** If both versions remain valid and the release target permits the older one, stay pinned and record why. If adoption is required, create a successor at a safe boundary. Stop or quarantine a withdrawn, unauthorized, physically missing or unsafe dependency immediately. An ordinary new publication does not revoke the old edition. A breaking release for a different target need not interrupt the pinned target.
7. **Adopt.** Compare-and-set the active-run pointer using the prior generation. Mark predecessor outputs historical and fence late writes by run and attempt. Recompute the reverse dependency closure of changed pins and all derived evidence, claims and test results. Reuse only outputs with identical verified dependency sets, source and environment whose permissions and validity still hold. Re-attest reuse in the successor. Unknown dependency provenance forces recheck. Old and new agents may work concurrently in explicitly separate runs. Never silently combine their results.
8. **Release.** Reconcile current family serials and withdrawals, exact manifest and artifact digests, required verifier outcomes, coverage and outstanding impacts. Revalidate the same decision under a short-lived release fence at the authority that commits the release. Reject a stale attempt or changed authority even after a successful test. Non-transactional external actions require their own conditional precondition and idempotent receipt or explicit reconciliation. Do not claim an atomic check across independent services.

**Example.** Invoice v4 expects currency v2 in cents. Publishing currency v3 in decimal units changes a shared assumption. The v4 run keeps using cents. An invoice-v4-only upgrade to currency v3 is an invalid dependency closure. Publish invoice v5 with currency v3, compare sample totals and rounding, then open a successor and rerun invoice and downstream tax checks. An unrelated rendering output with attested inputs can be reused. If v2 was withdrawn for incorrect rounding, quarantine old results even if no impact arrived. Historical context about cents must not boost tools or evidence for the decimal run.

## Integration without rewriting coordination

- Put the full manifest in the registry, never in `WorkspaceCell` or a memory result. Pass an opaque `runId` and digest in the launcher binding, artifact provenance and verifier request. Keep existing `command.teamRunId` unchanged. Use `processRunId` for a process when available. Add versioned output fields under `output.contractEvidence`. Existing consumers can ignore this envelope. A new release gate must require it for participating runs.
- Declare each stable family, including transitive dependencies, in `contractRefs`. Use immutable edition references as optional extra diagnostics. A family publication fan-out must always include the stable family. Reconcile from the registry on start, renewal, compaction, reconnect, lease expiry and finalization. Validate an unexpired lease independently of message arrival. Report any mismatch between declared and observed dependencies.
- An impacted consumer reads `listImpacts`, fetches the change via `readWorkspaceEvents`, then discusses it in the **affected problem’s channel**. Record a disposition, explicitly acknowledge, and return the selected action and resulting verification evidence to the publisher there. Cite the actual impact ID. Issue a further work change if the resolution affects another task. No synthetic acknowledgment from a memory callback. If no active consumer was reached, retain the publication for reconciliation.
- In a dedicated dependency index store `(family, edition, run, problem, actor, attempt, observedAt)`. Do not use intent matching as the only inventory. A missed or delayed match cannot authorize release. With no celld backend the registry and runner still enforce pins, but automatic impact handoff is unavailable.
- Keep exploratory previews visibly separate. A preview may follow the latest head, compare revisions and estimate impact. It never produces an accepted result. A future “reload” command can create a successor in one action. No mutable mid-step adoption in v1.

## Authority that stays live

A frozen input never freezes authorization, revocation, a required fix, or the local Decision Wiki. A changed governing decision always gets current, complete delivery through the existing gate. Revalidate the affected run or halt if current governance contradicts a pin. Never downgrade a required safety rule to replay history. Acknowledging an impact cannot attest delivery or grant missing rights.

The diagnostic archive retains exact observations under their original edition set. Search may show an older run with clear labels if permitted. Automatic feedback requires identical relevant contract digests, compatible current tree state and fresh support. A superseded or inaccessible contract can never be inferred from a previous agent's message. The historical answer to “why did we do that?” and the current answer to “can we use it?” are independent queries.

## Registry API and failure semantics

The minimum registry can be a separately versioned, single-writer database and immutable approved object store. A compatibility label, schema migration or archive format version does not implicitly revise a work contract. The field `runId` in this document is a logical, sealed unit of work that can span multiple processes and agents. The active pointer is scoped to a project and workstream. A service rollout can continue to support several such manifests concurrently.

| Operation | Required precondition | Durable result |
|---|---|---|
| `stageEdition` | Authenticated publisher, owned family, exact immutable bytes, full dependency descriptors and validation suite | New immutable edition or verified replay. A corrected edition gets a new identity. |
| `publish` | Authorized track, edition, expected publication serial and classification | Publication, new head, incremented serial and outbox. Competing stale writer gets `HEAD_MOVED`. |
| `inspect` / `compare` | Reader has access to each selected edition | Exact descriptors, difference in dependency closure, changed semantics, tested direction, countable unknowns and relevant dispositions. No adoption. |
| `resolve` / `seal` | Approved track selectors or explicit accepted editions, one consistent cut, verified closure and artifact access | Immutable manifest, dependency index and receipt. On inconsistent closure return `MIXED_PINS`. A denied dependency yields an unavailable plan with no inaccessible details. |
| `adopt` | Run owner, prior active pointer generation, successor parent equals prior run, current grant | New active pointer and attempt fence, invalidation work set and required delivery for every joining participant. Stale generations return `FENCED`. |
| `attestConsumption` | Authenticated participant and host, current attempt, exact observed artifact and manifest identities | Historical delivery record. A hash mismatch holds dependent work. Reading a proposal does not attest loading it. |
| `withdraw` | Authorized owner or delegated safety authority, affected edition or release target, reason, effective time | Monotonic withdrawal record and new authority generation, eligibility invalidation and durable notice. Publication rollback cannot undo a withdrawal. |
| `verifyOutput` / `commitAcceptance` | Output and actual dependency digests, suite results, run and attempt, live pin, governance and release preconditions | A verifier receipt then a conditional acceptance. Stale proof requires revalidation. Missing trusted coverage stays unverified. |

All mutations take a principal-bound idempotency key. A timeout followed by an identical replay retrieves a receipt, even if its run is no longer active. A changed request under that key is rejected. No read of that receipt reopens an old grant. Keep a history of pointers so two teams can answer separately which edition a run loaded and which edition a track advertised at any point. Track changes are forward publications even when restoring an earlier authorized edition.

**Compatibility is a relation between concrete editions and consumers.** A producer that adds an optional field can still break a strict decoder. A result with identical JSON and different units can break every consumer. Test old producer with new consumer and new producer with old consumer independently, including errors, ordering, defaults, precision, missing fields and operational expectations. A family owner classifies changes as compatible for a tested pair, incompatible or unknown. A semantic version is a useful label. Never accept it as a test result.

**Drafts and discovery.** Operators can inspect mutable work-in-progress through a preview. A contract authored during a run is an output of that run. It becomes another run’s input only upon publication, resolution and delivery. An experiment intentionally comparing old and new contracts uses two isolated manifests and a comparator that records both. Work that discovers an undeclared dependency stops at that boundary. Schedule a new run even if the expected output is unchanged. Avoid resealing after ordinary scratch-file edits by separating pinned external inputs from a run's changing work products.

**Publication is a signal, withdrawal is a stop condition.** A new compatible publication may invalidate a short-lived verification lease, requiring a fresh eligibility check, while leaving pinned computations intact. A withdrawal can prevent further use immediately at the authority. A disconnected participant cannot claim current eligibility. Never issue a stale release on the strength of a cached manifest. A historical accepted record remains historical. Track current recall or remediation separately.

### Local model check

We enumerated a [single-authority model](lab/editions.py) with atomic operations. [Recorded output](lab/editions.json)

- Of the three orderings of read, publish and seal that preserve read before seal, the one with publication between read and seal rejects the stale track selection. The other two seal complete old or new closures.
- All 120 permutations of a publication, adoption, withdrawal, attempt restart and release were checked starting from an old verifier receipt. The 24 with release first accepted that receipt. The other 96 required new verification. The model conservatively fences a verifier proof even on a head change. After rechecking, an authorized old target can still accept its exact old edition.
- The fixture also checks concurrent successors, stale retries, withdrawal, incompatible transitive pins, unchanged historical digests, safe reuse of an unrelated cover and rechecking invoice, tax and an unknown dependency set.

The model assumes serializable authority and known dependency tuples. It does not prove a distributed implementation, storage crash recovery, artifact authentication or host delivery. A production trial must reproduce these outcomes with racing writers, delayed messages, worker restarts, missing versions and cross-client loaded bytes. An additional independent review of this appendix was not performed. The main cross-review and two reducer probes covered the underlying notification and pinning issue.
