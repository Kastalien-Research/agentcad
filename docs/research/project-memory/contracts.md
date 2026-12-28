# External references and contract versions

[Design overview](README.md) · [Storage](storage.md) · [Feedback](feedback.md) · [Test results](evidence/README.md)

**The producer owns notification.** A may publish a change without waiting for B to acknowledge, agree or act. Unicomplex shows A the affected work, its owner and the route to that owner at the change. Ideally A contacts B just before or immediately after publication. Record whether that happened, including late and absent notices. A working two-way route is essential regardless of when A uses it.

**Proposed version policy.** Pin the inputs to each run and keep watching their sources. A new revision can prompt a comparison, continued use of a permitted pin, a successor run or a stop. A missed message cannot change the original manifest. An owner can withdraw permission to use a revision at any time.

A contract is any independently governed input a consumer relies on. Examples include a JSON schema plus error behavior, a pricing rule plus its units, a coordinate datum, or the assumption that a tool returns sorted results. A belief about a contract has no power to change it.

## Who needs to know

Picture a floor plan shared by an architect and an electrical engineer. The architect moves a wall. The electrical drawing still has outlets along the old wall. The architect can identify the risk without knowing how to redesign the circuit. The workspace should surface the electrical drawing and its current owner while the architect is making the change.

The corresponding **XREF** is a durable dependency from a task, decision or output to a source governed elsewhere. A stable name identifies the source across revisions. The consuming work identifies the property it relies on and the edition it used. The current owner answers for that work even if its original author has left.

**Who relies on whom?** B’s work depends on a property of A’s output. B is the consumer. A controls the source. In the building, the electrical engineer relies on the architect’s wall position to place outlets. A person can leave while that dependency remains. The notification rule favors reaching a plausible stakeholder. **Ping B immediately even when use is uncertain.** B can acknowledge receipt or say that the change does not apply.

| Evidence about B | Interpretation and action |
|---|---|
| B’s importer divides A’s amount by 100 because A sends cents. | Confirmed dependency. Ping B now. Whether this release receives decimal amounts is a separate question. |
| B opened A’s pricing document. We have no evidence B uses the amount field. | Possible dependency. Ping B now and label it possible. B might use only customer names. A receipt stops reminders. “Doesn’t apply” also records B’s assessment. |
| The importer uses cents, but B left the team. | The dependency is established. Find and ping the current owner. Keep unassigned work visible to the coordinator. |

| In the building | In the two-agent example |
|---|---|
| The architect owns the floor plan. | A owns the amount returned by a pricing service in `pricing/`. |
| The electrical engineer relies on a wall’s position. | B owns invoice import in `invoices/` and relies on amounts in cents under currency edition c2. |
| The wall moves while the electrical plan stays put. | A publishes c3 in decimal units. The field name and JSON type stay the same. If B consumes c3 unchanged, its division by 100 turns 12.50 into 0.125 before rounding. |
| The architect contacts the person responsible for the electrical plan. | A sees B, the invoice task, the unit dependency, the old and new editions and a channel action in the change result. A opens that task’s conversation. |

**Materiality test.** Would knowing the change plausibly alter what another owner should do, verify, deliver or refrain from doing? Include changed behavior, assumptions, decisions and corrections as well as published interfaces. A change can be material before anyone has demonstrated a failure. A purely editorial correction with no plausible effect can remain in history. Uncertain consequences for a known dependency call for review. Severity determines urgency separately.

**What the producer sees.** Preview the affected tasks when the proposed change is specific enough. At the change itself, recheck current assignments and return the result directly to the producer in the same operation. For a contract, this is the publication step. A change detected afterwards goes to the responsible producer at the next available turn. Identify confirmed and possible stakeholders separately. Ping each immediately on first notice. Reuse an existing request if an advance warning already covered this exact change. Use only authorized observations. Opening a reference is enough for a possible match when that event is visible to the coordination service. Never expose private reading activity to an unauthorized party. A separate dashboard the agent must remember to check is insufficient.

> **Currency c2 → c3 · Review invoice import**
>
> **B owns invoice import.** Its importer consumes c2 amounts in cents. The proposed c3 field uses decimal units. Paths are disjoint.
>
> **Open the invoice task’s channel** · Explain the change, request a units check and track B’s response.

**Find the work, then its owner.** Match authorized active declarations, shared assumptions, contract names and observations tied to the source. Include plausible users such as an agent that opened the relevant reference. Follow retained outputs and decisions to indirect consumers. Combine matching reasons per target and let the producer add omitted stakeholders. Preserve its uncertainty and avoid claiming a confirmed dependency, forcing adoption or notifying unrelated agents.

**Distinguish use from authority.** A record that B opened the pricing document justifies a possible-match ping. B’s [action declaration](grounding.md#what-the-agent-records) can identify the particular field, version and module behind its calculation. Either route can surface a stakeholder even without shared paths. A declaration is evidence of stated reliance. Confirm actual consumption separately. A verified dependency uses the registry’s binding and tests. If it was missing from a sealed run, stop the affected portion and open a successor. A topic match alone suggests a place to investigate. It cannot supply an edition, force adoption or suppress an existing notice.

An expired agent lease ends a live subscription. The drawing can still be in use. Keep an obligation against the work until an authorized owner can answer or retire it with a reason. On reassignment, transfer outstanding review to the successor and retain authorship. If no owner or channel is available, surface the routing problem to an authorized coordinator. Flag the producer’s own dependent work for a local check. Show only permitted details and route restricted cases through an authorized intermediary. An empty list means no visible matches. Label incomplete coverage and never certify safety from that count.

For the [opening message and reply](protocol.md#the-producer-opens-the-conversation), the unit of coordination is one change and one affected responsibility. For acceptance, the unit is the actual output under its verified contract.

## In AutoCAD

| Mechanism | Documented behavior | Useful precedent |
|---|---|---|
| Ordinary DWG external reference (xref) | [Attach](https://help.autodesk.com/cloudhelp/2026/ENU/AutoCAD-Core/files/GUID-A987D2FF-45BD-474E-99C1-E6316A42F667.htm) links a drawing. Opening the host brings in the currently saved reference. During work AutoCAD [periodically checks the reference and can prompt for reload](https://help.autodesk.com/view/ACD/2027/ENU/?guid=GUID-3DE106E0-95E7-493C-9C03-8EA2BB6FA90C). [Xref Compare](https://help.autodesk.com/view/ACD/2027/ENU/?guid=GUID-94951E33-4FDB-460E-9732-9186CCFDA53F) exposes differences. | Separate what is loaded from what is available. An open drawing can be out of date. Reopening an ordinary drawing can change its inputs. |
| [Bind for archive](https://help.autodesk.com/view/ACD/2026/ENU/?guid=GUID-1BC15FC3-D900-4293-B210-BFC3B9C088BC) | Incorporates a reference into the drawing, ending the live link. [eTransmit](https://help.autodesk.com/view/ACD/2026/ENU/?guid=GUID-C32FA153-88D6-41D9-B868-0DFF59509CD2) can package the drawing with its dependencies. | Capture an exact set for a handoff. Packaging alone does not make the files immutable. |
| [Civil 3D data references](https://help.autodesk.com/view/CIV3D/2026/ENU/index.html?guid=GUID-B079A088-6594-4095-A50B-7A8FC5770C5C) | Opening synchronizes. During work an outdated reference is flagged and can be synchronized. | Signal at the affected dependency. |
| [Autodesk Vault revisions](https://help.autodesk.com/cloudhelp/2026/ENU/Vault-General/files/GUID-1FAD3749-175C-485F-A09E-41EA5D41E5CA.htm) | A revision can contain multiple saved versions. A reference can stay on an old revision when a new one is created, yet absorb edits within the old revision. Lifecycle and released-version preference affect selection. | A label like revision B is insufficient for exact replay. Pin the actual version and content. |
| [Design Collaboration packages](https://help.autodesk.com/cloudhelp/ENU/Collab-Timeline/files/Design_Collab_Packages.html) | Teams can share, inspect and then consume a package. | Publishing and consuming are separate actions. |

The last three rows describe related Autodesk workflows. Ordinary AutoCAD XREFs can make a changed drawing visible. The architect’s responsibility to contact affected colleagues is a professional practice we are adopting as a workspace rule. AutoCAD does not enforce that human agreement. Unicomplex would also keep an exact run manifest across resume.

## Poll the reference and listen for events

Use two routes to the same review. They cover different failure modes.

1. **Targeted event.** A producer reports a change. An impact event can prompt the affected client to fetch the exact change and opening message promptly. Keep this path even when the client retrieves events by polling. Its source is the reported impact.
2. **Independent XREF check.** While dependent work is active, periodically compare its pins and last reviewed source positions with the authoritative source histories. Repeat at start, resume, lease renewal, reconnection, context reset, sensitive use and release. This check must still work if no impact was ever emitted. Inspect source revisions directly, including changed tracked inputs that bypassed a report. Surface unexplained drift for review without treating a draft as a published edition.

An agent may cite a mutable URL. Preserve the permitted observation with its source identity, edition if known and observation time. A cited URL with no stable edition remains a lead. Promote it to a required contract only through the authorized registry and a verified snapshot or handshake. If polling can see only the latest bytes, report the missing history. Equal bytes on two visits cannot rule out an intervening withdrawal.

Track **loaded**, **available**, **last checked** and **last reviewed** separately. Fetch intervening changes in order, including withdrawals and reversions. Persist the checked position with outstanding review items before advancing it. Advance the reviewed position only through contiguous dispositions. A gap or unavailable source leaves coverage uncertain and triggers a fresh comparison. A restored file can match its old bytes after an intervening withdrawal.

If polling discovers a missed change, create or recover the same [exchange](protocol.md#delivery-and-recovery), ping affected owners immediately on discovery and prompt the producer or successor to follow up. Reuse earlier notices and acknowledgments. Keep the initiator and the independent observer distinguishable. Checking an event queue twice cannot detect an omitted report. Private scratch changes outside the observed sources remain outside coverage.

Three clocks answer different questions. Source polling discovers unreported changes. The time from publication to outreach measures producer behavior. The [reminder schedule](protocol.md#when-a-request-arrives) starts when a request reaches its destination. Source polling never delays the first ping. Validate authority again at the affected action.

## What the existing Hub can prove

The [celld reducer](../../../src/celld/domain/reducer.ts) compares exact contract strings across other agents’ unexpired intents. The comparison spans team run labels. Paths match at segment boundaries, including ancestors and descendants. Use `src` for a tree. `src/**` is literal. The current `expectedRevision` protects a workspace mutation, `intentGeneration` versions one agent's declaration for one problem, and `sequence` locates a journal event. None identifies a contract version. The plugin can reuse `teamRunId` across sessions of an enrollment.

We executed the [pinned reducer](lab/hub-contract.mjs) with disjoint file scopes, replayed every accepted event, and checked saved output. [Results](lab/hub-contract.json)

| Consumer declares | Writer reports | Impacts | Outcome |
|---|---|---:|---|
| `price@1` | `price@2` | 0 | A version-only key missed its consumer. |
| `price` and `price@1` | `price` and `price@2` | 1 | Blocking survived a new intent generation. After acknowledgment, the reducer accepted output still citing v1. |
| `price`, expired lease | `price` | 0 | A resumed consumer must reconcile independently. |
| `price`, same actor | `price` | 0 | The writer must check its own dependencies. |

The shipped reducer returns impact IDs and a count. It does not present this stakeholder review, detect every unreported edit or guarantee a two-way exchange. An acknowledgment can lift its blocking check. A verifier must separately establish the artifact’s compatibility and eligibility for release.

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
4. **Publish and contact.** A may give an advance warning marked as a proposal or send a notice when publishing. Commit the publication, classification and affected work at the registry. Record the outstanding need for contact even if A has sent nothing. Queue authorized notices for both known and possible matches without waiting for A to write a follow-up. Associate an advance warning with the eventual revision and state whether the proposal shipped, changed or was abandoned. An acknowledgment of a proposal cannot cover a different change. No channel delivery, receipt or approval from B is a precondition for A to publish. Keep sensitive evidence out of broad events.
5. **Compare.** Present loaded and available IDs, content diff, changed assumptions and tests, affected readers and outputs, and compatibility in both producer/consumer directions. Re-run the current suite against the actual candidate artifacts. A label like “minor” has no effect without evidence. Unknown compatibility defaults to review. Preserve links to tested pairs and report scope.
6. **Decide.** If both versions remain valid and the release target permits the older one, stay pinned and record why. If adoption is required, create a successor at a safe boundary. Stop or quarantine a withdrawn, unauthorized, physically missing or unsafe dependency immediately. An ordinary new publication does not revoke the old edition. A breaking release for a different target need not interrupt the pinned target.
7. **Adopt.** Compare-and-set the active-run pointer using the prior generation. Mark predecessor outputs historical and fence late writes by run and attempt. Recompute the reverse dependency closure of changed pins and all derived evidence, claims and test results. Reuse only outputs with identical verified dependency sets, source and environment whose permissions and validity still hold. Re-attest reuse in the successor. Unknown dependency provenance forces recheck. Old and new agents may work concurrently in explicitly separate runs. Never silently combine their results.
8. **Release.** Reconcile current family serials and withdrawals, exact manifest and artifact digests, required verifier outcomes, coverage, outstanding impacts and the outcomes of relevant conversations. Revalidate the same decision under a short-lived release fence at the authority that commits the release. Reject a stale attempt or changed authority even after a successful test. Non-transactional external actions require their own conditional precondition and idempotent receipt or explicit reconciliation. Do not claim an atomic check across independent services.

**Example.** Invoice v4 expects currency v2 in cents. Publishing currency v3 in decimal units changes a shared assumption. The v4 run keeps using cents. An invoice-v4-only upgrade to currency v3 is an invalid dependency closure. Publish invoice v5 with currency v3, compare sample totals and rounding, then open a successor and rerun invoice and downstream tax checks. An unrelated rendering output with attested inputs can be reused. If v2 was withdrawn for incorrect rounding, quarantine old results even if no impact arrived. Historical context about cents must not boost tools or evidence for the decimal run.

## Integration without rewriting coordination

- Put the full manifest in the registry, never in `WorkspaceCell` or a memory result. Pass an opaque `runId` and digest in the launcher binding, artifact provenance and verifier request. Keep existing `command.teamRunId` unchanged. Use `processRunId` for a process when available. Add versioned output fields under `output.contractEvidence`. Existing consumers can ignore this envelope. A new release gate must require it for participating runs.
- Declare each stable family, including transitive dependencies, in `contractRefs`. Use immutable edition references as optional extra diagnostics. A family publication fan-out must always include the stable family. Reconcile from the registry on start, renewal, compaction, reconnect, lease expiry and finalization. Validate an unexpired lease independently of message arrival. Report any mismatch between declared and observed dependencies.
- A owns the first agent-authored message in each **affected problem’s channel**. The workspace can flag the change immediately if A has not yet written. Preserve the actual author of each message. See [the exchange protocol](protocol.md#the-producer-opens-the-conversation) and [the Decision Wiki check](protocol.md#reread-the-wiki-before-the-next-change).
- Keep the authoritative dependency index separate from the optional graph. Record project, work or output ID, relied-on property, family and track, edition, run, problem, consuming actor, attempt, evidence and validity interval. Resolve the current accountable owner and assignment generation separately. Preserve historical consumers. Without celld, keep the run checks and expose unavailable automatic handoff. The optional [module association score](grounding.md#a-bm25-experiment) has no authority over this index.
- Keep exploratory previews visibly separate. A preview may follow the latest head, compare revisions and estimate impact. It never produces an accepted result. A future “reload” command can create a successor in one action. No mutable mid-step adoption in v1.

## Authority that stays live

A frozen input never freezes authorization, revocation, a required fix, or the local Decision Wiki. A changed governing decision always gets current, complete delivery through the existing gate. Revalidate the affected run or halt if current governance contradicts a pin. Never downgrade a required safety rule to replay history. Acknowledging an impact cannot attest delivery or grant missing rights. A newly arrived, unanswered message for a module can also require a fresh read in the recipient's session even when every wiki byte is unchanged.

The diagnostic archive retains exact observations under their original edition set. Search may show an older run with clear labels if permitted. Automatic feedback requires identical relevant contract digests, compatible current tree state and fresh support. A superseded or inaccessible contract can never be inferred from a previous agent's message. The historical answer to “why did we do that?” and the current answer to “can we use it?” are independent queries.

## Registry API and failure semantics

The minimum registry can be a separately versioned, single-writer database and immutable approved object store. A compatibility label, schema migration or archive format version does not implicitly revise a work contract. The field `runId` in this document is a logical, sealed unit of work that can span multiple processes and agents. The active pointer is scoped to a project and workstream. A service rollout can continue to support several such manifests concurrently.

| Operation | Required precondition | Durable result |
|---|---|---|
| `stageEdition` | Authenticated publisher, owned family, exact immutable bytes, full dependency descriptors and validation suite | New immutable edition or verified replay. A corrected edition gets a new identity. |
| `previewImpact` | Proposed delta, publisher, affected properties and authorized scope | Current owners, tasks, reasons, evidence, contact actions and coverage at a stated cut. Recheck on publication. |
| `publish` | Authorized track, edition, expected publication serial, producer and classification | Publication, new head, incremented serial, affected work and authorized notice requests. Return pending routes to the producer. Never wait for recipients. Competing stale writer gets `HEAD_MOVED`. |
| `checkReferences` | Authorized work binding, source positions and active pins | Intervening changes, gaps and outstanding reviews. Reconcile by stable identity even after missed events. Keep adoption separate. |
| `inspect` / `compare` | Reader has access to each selected edition | Exact descriptors, difference in dependency closure, changed semantics, tested direction, countable unknowns and relevant dispositions. No adoption. |
| `resolve` / `seal` | Approved track selectors or explicit accepted editions, one consistent cut, verified closure and artifact access | Immutable manifest, dependency index and receipt. On inconsistent closure return `MIXED_PINS`. A denied dependency yields an unavailable plan with no inaccessible details. |
| `adopt` | Run owner, prior active pointer generation, successor parent equals prior run, current grant | New active pointer and attempt fence, invalidation work set and required delivery for every joining participant. Stale generations return `FENCED`. |
| `attestConsumption` | Authenticated participant and host, current attempt, exact observed artifact and manifest identities | Historical delivery record. A hash mismatch holds dependent work. Reading a proposal does not attest loading it. |
| `withdraw` | Authorized owner or delegated safety authority, affected edition or release target, reason, effective time | Monotonic withdrawal record and new authority generation, eligibility invalidation and durable notice. Publication rollback cannot undo a withdrawal. |
| `verifyOutput` / `commitAcceptance` | Output and actual dependency digests, suite results, run and attempt, live pin, governance and release preconditions | A verifier receipt then a conditional acceptance. Stale proof requires revalidation. Missing trusted coverage stays unverified. |

All mutations take a principal-bound idempotency key. A timeout followed by an identical replay retrieves a receipt, even if its run is no longer active. A changed request under that key is rejected. No read of that receipt reopens an old grant. Keep a history of pointers so two teams can answer separately which edition a run loaded and which edition a track advertised at any point. Track changes are forward publications even when restoring an earlier authorized edition.

**Compatibility is a relation between concrete editions and consumers.** A producer that adds an optional field can still break a strict decoder. A result with identical JSON and different units can break every consumer. Test old producer with new consumer and new producer with old consumer independently, including errors, ordering, defaults, precision, missing fields and operational expectations. A family owner classifies changes as compatible for a tested pair, incompatible or unknown. A semantic version is a useful label. Never accept it as a test result.

**Drafts and discovery.** Operators can inspect mutable work-in-progress through a preview. A contract authored during a run is an output of that run. It becomes another run’s input only upon publication, resolution and delivery. An experiment intentionally comparing old and new contracts uses two isolated manifests and a comparator that records both. Work that discovers an undeclared dependency stops at that boundary. Schedule a new run even if the expected output is unchanged. Avoid resealing after ordinary scratch-file edits by separating pinned external inputs from a run's changing work products.

**Publication is a signal, withdrawal is a stop condition.** A new compatible publication may invalidate a short-lived verification lease, requiring a fresh eligibility check, while leaving pinned computations intact. A withdrawal can prevent further use immediately at the authority. A disconnected participant cannot claim current eligibility. Never issue a stale release on the strength of a cached manifest. A historical accepted record remains historical. Track current recall or remediation separately. The authority can withdraw immediately even if nobody can answer. Queue the producer’s notices as part of withdrawal.

### Local model check

We enumerated a [single-authority model](lab/editions.py) with atomic operations. [Recorded output](lab/editions.json)

- Of the three orderings of read, publish and seal that preserve read before seal, the one with publication between read and seal rejects the stale track selection. The other two seal complete old or new closures.
- All 120 permutations of a publication, adoption, withdrawal, attempt restart and release were checked starting from an old verifier receipt. The 24 with release first accepted that receipt. The other 96 required new verification. The model conservatively fences a verifier proof even on a head change. After rechecking, an authorized old target can still accept its exact old edition.
- The fixture also checks concurrent successors, stale retries, withdrawal, incompatible transitive pins, unchanged historical digests, safe reuse of an unrelated cover and rechecking invoice, tax and an unknown dependency set.

The model assumes serializable authority and known dependency tuples. It does not prove a distributed implementation, storage crash recovery, artifact authentication or host delivery. A production trial must reproduce these outcomes with racing writers, delayed messages, worker restarts, missing versions and cross-client loaded bytes. An additional independent review of this appendix was not performed. The main cross-review and two reducer probes covered the underlying notification and pinning issue.
