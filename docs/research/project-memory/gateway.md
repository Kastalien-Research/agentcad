# What could Unicomplex know at the model boundary?

[Overview](README.md) · [Contract versions](contracts.md) · [Claude Code exploration](evidence/gateway/note.md) · [Codex review](evidence/gateway-review/review.md) · [Experiments](lab/README.md)

**Separate research question.** No part of the memory proposal depends on proxying inference. This note establishes neither a product requirement nor a plan to route anyone's account.

The most interesting object is a **per-attempt record of the evidence sent for a decision**. For example, six agents may have access to a new units contract. One read it, two received the old version in newly assembled requests, another saw a summary that omitted the units, one was sent only an opaque continuation, and the sixth used an unobserved route. A project can distinguish those cases if it records the right evidence. Counting six subscribers, six notifications, or six successful requests cannot answer that question.

A gateway can be a common witness for requests that pass through it. The interesting project-level operation joins those observations with facts the host, registry, tools and workspace own. That join can survive an agent exiting, changing model or compacting its history.

## Which claims have witnesses?

| Question | Strongest direct witness | Limit |
|---|---|---|
| What was eligible, retrieved, omitted or clipped, and why? | Host or selector’s candidate list, policy, byte budget and selection receipt | A relay sees only the submitted result. |
| Which contract, evidence spans, instructions and tool schemas occurred in the submitted request? | Host transport record or relay ingress, plus verified segment identities | A text match alone cannot identify its source. A remote handle, summary or transformed part has weaker evidence. |
| What left the last controlled hop? | Relay egress manifest and send status per attempt | A successful local write cannot certify complete upstream receipt. Record provider acknowledgments separately. |
| Did the model process a particular statement? | Ordinarily unknown | Service-side context, opaque continuations, truncation and provider-added content may be invisible. Presence establishes no comprehension or causal effect. |
| Was a tool proposed, accepted, attempted, successful or later undone? | Stream frames, host dispatch decision, executor receipt, verifier or fresh state inspection respectively | A result in a later request is an assertion about an execution. A current file alone cannot identify a past writer. |
| What did the fleet spend? | Per-attempt reported usage, missing-report count, provider accounting and route inventory | Unreported usage stays unknown. Reported units need a tariff and billing reconciliation. No whole-fleet total from partial coverage. |
| What changed after compaction? | Compare actual request segments before and after a recorded boundary | Rewording can preserve meaning. A repeated prefix need not represent repeated retrieval or a cache hit. |

The word “own” here means maintain an independently inspectable record while authorized. Content rights and persistence permissions remain with the applicable parties. A project can keep short-lived receipts without collecting complete prompts.

## Evidence from two actual clients

[Fixture](lab/wire.py) · [Normal results](lab/wire.json) · [Interrupted results](lab/wire-faults.json)

Fresh one-off client processes used temporary homes, a fictional credential, an empty working directory, one synthetic local MCP server, and **a loopback endpoint in place of a provider**. The endpoint emitted scripted streaming events. No live model evaluated these requests and there was no forwarding hop. The observation log retains presence flags for fictional markers, event types and counts. The tool independently recorded the lookup. We checked for a final mock marker in client output.

| Installed client | Request observed in this configuration | Last event sent on the interrupted first request | Tool receipts | Matching tool result in request 2 |
|---|---|---|---:|---|
| Codex CLI 0.180.0 | `/v1/responses`, developer role in input, nested MCP tool namespace | `response.output_item.done` | 1 | Yes |
| Claude Code 2.1.358 | `/v1/messages`, top-level system, flat tool name | `content_block_stop` | 1 | Yes |

The normal first responses ended with `response.completed` and `message_stop` respectively. In the fault fixture we sent the complete action block, omitted the remaining completion event(s), then closed the connection. In **both** conditions each client issued two marked requests, one lookup ran, and the terminal marker for the second response appeared. The first parser expected flat tools and missed the Codex namespace. It produced a plausible final answer with zero tool invocations. The corrected test checks the independent receipt as well as the answer.

**Consequence.** A controller that treats missing stream completion as a safe reason to repeat an action could duplicate work. A controller wishing to withhold a particular tool call must decide before releasing a complete actionable block and still rely on the host or executor for enforcement. Buffering affects latency and streaming semantics. These results establish behavior for this fixture and versions only. Test earlier cuts, timeouts, cancellation, mixed tool blocks, parallel calls, retries, subagents and client upgrades separately.

Claude Code independently [proposed an ambiguous retry](evidence/gateway/note.md). The [opposing review](evidence/gateway-review/review.md) constructed five different downstream outcomes with byte-identical serialized relay records. It also enumerated 768 closed synthetic worlds. A shared collector with complete host transport logs matched the relay on total attempts, logical linkage, shared prefix and reported units with missing count. Adding the relay to full host and selection receipts resolved 256 additional answers about an upstream proposal before downstream loss. It added zero execution answers. In the 1,536-world variant with a possible invisible bypass, the relay could never certify whole-fleet totals. These counts depend on the probe's construction. They are proofs by example, with no estimated production frequency.

### What crossed a real compaction boundary

[Client fixture](lab/compact.py) · [Recorded observations](lab/compact.json)

We also exercised **native context management** in the same installed CLIs, each against the local endpoint. The stub returned a summary that deliberately omitted the lookup value. We marked the original request, tool call ID, result, summary and continuation separately. Each run produced exactly one independent successful lookup.

| Client | How we caused and identified the boundary | What appeared in the continuation |
|---|---|---|
| Codex | The stub reported 41,003 total tokens against a 32,000 token auto-compaction threshold. The next request included our custom compaction instruction and the exact result and ID. The following request included the scripted summary. The observed sequence identifies the boundary. There was no explicit marker in stdout. | Original user marker and summary. Neither exact value nor tool call ID. |
| Claude Code | A fresh session was resumed with `/compact`. The client emitted `compact_boundary`. The tool value and ID appeared in requests during compaction. We resumed again with a new message. | Prior answer marker, summary and new message. Original user marker, exact value and tool call ID absent. |

See the [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference) and [Claude Code context documentation](https://code.claude.com/docs/en/context-window#what-survives-compaction). This is a reproducible loss of **specific bytes** in the observed input lists. Synthetic usage triggered Codex, and the endpoint supplied the summary. We cannot infer a natural compaction frequency, semantic forgetting, loss from disk, loss from every request field, or whether a real model would remember or recover the answer. The experiment shows why an executor receipt, a replayable evidence address and a request history serve three different purposes. The [behavior study](lab/quality/README.md) tests recovery using fresh API calls separately.

## Supported paths worth distinguishing

- **Codex.** OpenAI documents [connecting to a model gateway](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway), including provider credentials and ChatGPT sign-in for first-party OpenAI inference subject to its routing and authorization requirements. [Compatibility](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility) includes Responses, incremental streaming, errors, follow-up history, tool-call IDs and outputs, and continuation semantics when enabled. Model routes do not automatically cover local tools, MCP, separate services or other clients.
- **Claude Code.** Anthropic documents [gateway routing and subscription behavior](https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways). A saved login can remain active when only the endpoint changes. A gateway credential can instead determine billing. [Its compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol) specifies formats, feature headers, token counting and retry behavior. Claude Code support concerns Claude models. A gateway must preserve [streaming semantics](https://platform.claude.com/docs/en/build-with-claude/streaming).
- Those documents describe supported configurations. This study exercised local mock endpoints with a mock credential, without qualifying real sign-in, subscription eligibility, policy enforcement, remote traffic, caching, forwarding fidelity or failover. No existing configuration was changed. Product support must be checked per installed version and organization.

## What a project could maintain at runtime

One useful first view would answer “Which workers need a recheck when currency c2 is withdrawn?” A subscriber list overcounts. A search of agent notes can miss a stale input repeatedly carried forward. An exposure record lets the project partition workers by actual evidence and preserve uncertainty.

| Observation before withdrawal | What the project can conclude | Safe next step |
|---|---|---|
| Verified c2 span in an outbound model request | A controlled hop sent c2 | Inspect downstream claims and artifacts under that request. Keep the registry veto live. |
| A c2 span was selected, then absent from the complete submitted parts | Retrieval alone did not establish submission | Check for a summary, opaque continuation, alternate request or host-only use. |
| A c2-dependent summary was sent with known provenance | The output may carry the assumption indirectly | Invalidate the derived packet and check its children. |
| Only an opaque handle or uncovered route is known | Exposure is unresolved | Require fresh evidence for sensitive release. Never assert non-exposure. |
| A tool actually consumed c2, with an executor receipt | A dependency was used even if no prompt mentioned it | Follow actual consumption to the artifact and reverify under the applicable edition. |

For [producer-initiated contact](protocol.md#the-producer-opens-the-conversation), an observed opening in B’s submitted request can help diagnose a missed handoff. It cannot establish B’s response, A’s readback or an agreement. Only the targeted agent’s acknowledgment or answer stops reminders. A model request containing the wiki cannot acknowledge a message. A and B still use the affected task’s channel. Source polling and follow-up must also work with no gateway.

A submitted request can include the [resource pointer for an action](grounding.md). Keep the agent’s declaration, a retrieved document, evidence of submission and an executor’s verified use distinct. No provider route is required to store an agent’s project history. A gateway alone cannot attest unsubmitted local activity or determine why the agent chose a resource.

A **logical inference** is an intended request from a run and agent. There may be several client attempts, and each relay may make several upstream attempts. One user turn can cause several logical inferences. Use explicit correlation from a trusted launcher. Keep unlinked attempts unlinked. Never infer retries solely from identical bytes.

| Record | Candidate fields |
|---|---|
| Scope | audience, project, run and manifest digest, actor, host process, session, child, turn, model step, context epoch, route coverage, logical request, parent |
| Attempt | unique hop and attempt IDs, upstream retry parent, requested and observed model identifiers, API dialect, capabilities, catalog version, idempotency support, timing, status, associated provider ID when permitted |
| Segment | ordered role and part index, kind, eligible source and span, transformation and version, length, scoped equality token when permitted, observed / reported / inferred / unknown, omission reason when known |
| Boundaries | selection cut, host submission, relay ingress, relay egress, provider acknowledgment, first and last frame, complete tool proposal, host acceptance, actual execution, observed result, downstream receipt, terminal, timeout or cancellation |
| Accounting | reserved budget, provider-reported input / cached / output units, tariff version, charge reconciliation, missing reports, failed or ambiguous attempts |

Represent this as a partial order. Each fact carries its witness, exact scope, transport, observed time, durable identity, permitted retention and degree of certainty. One receipt can confirm a local action while another marks an upstream attempt incomplete. Retain these two truths. Private authorization headers, provider secrets, unapproved content, hidden reasoning and opaque continuation bytes have no place in a searchable archive. Treat request equality tokens as sensitive and scope them to an approved audience and lifetime. Restrict administrative use separately from agent recall.

**Three useful joins**

1. **Reconstruct exposure.** For a withdrawn contract, start from known consumption and output dependencies. Distinguish exact submitted bytes, transformed content, reference only, confirmed omission, and unknown. Use this to prioritize rechecking agents. Keep [manifest validation](contracts.md) authoritative.
2. **Diagnose lost context.** Match a retrieved span to the last request where it was actually present. Determine whether a retrieval miss, selection decision, compaction boundary or downstream interruption explains the gap. Only a selector can directly record why it omitted something.
3. **Separate convergence from copying.** A shared prior observation repeated in three requests still has one origin. Similar conclusions after overlapping exposures are weak evidence of independence. Exposure history can flag possible dependence, but absence of a recorded overlap does not certify independent discovery.

## Relay, host collector and active assembly

A **collector** can ingest host and executor receipts off the request path. Its credibility depends on transport-level coverage. A **passive relay** adds a separately observable network boundary and may see transport retries that application events omit. An **assembler** chooses evidence during request construction. Its position may be in a cooperating host. It knows which candidates it considered and rejected.

If an assembler changes content, keep distinct submitted and forwarded manifests, an ordered diff and the host’s receipt of that diff. Otherwise the next turn or compaction may reconstruct a conversation that neither party sent. Changes can alter cache locality, order-sensitive inputs, instructions, tool result pairing and version semantics. Never rewrite provider-controlled parts. A separate, explicit experiment would be needed to justify any such authority. The [feedback experiment](feedback.md) can run entirely in the host.

Governance has stricter assumptions. A routed service could reserve budget against concurrent attempts and decline another request, while reconciling ambiguous charges later. That controls admission on covered paths. It cannot stop an already delivered action, an independent route or local computation. Explicitly define covered traffic, an authenticated binding, incomplete coverage and availability behavior before making enforcement claims. Never silently retry an ambiguous send over a direct fallback. A mandatory policy and a research observer need different outage behavior.

**Decision test if revisited.** Pick a concrete dispute, for example whether to retry after a missing result. Compare application logs, full host transport plus executor receipts, and the same evidence with a relay. Require an independently witnessed change in the correct disposition that justifies sensitive-data concentration, new failure modes and measured latency. If a collector settles the dispute, there is no information-based case for putting the relay in that path. This study leaves that decision open.

## What came back from real APIs

We also ran [one separate two-request exercise per provider](lab/provider.py) with approved API access and a fixed fictional dataset. [Recorded metadata](lab/provider.json) contains completion flags, frame counts and token totals. A small driver constructed and observed its own requests. It sent the same problem to both providers, forced one constrained lookup, accepted only the expected input, read the local fixture and submitted the result under the observed call ID. Both returned the exact synthetic ID in the final answer.

| Requested model | First / second HTTP status | Parsed SSE data frames | Reported input / output tokens, both requests | Independent local lookups | Linked return correct |
|---|---|---|---|---:|---|
| `gpt-5.4-nano-2026-03-17` | 200 / 200 | 14 / 12 | 353 / 28 | 1 | Yes |
| `claude-haiku-4-5-20251001` | 200 / 200 | 10 / 8 | 1,374 / 33 | 1 | Yes |

The call ID establishes a reference. The local fixture establishes execution. Provider stream completion, usage and a correct short answer establish more than local request construction alone, but still cannot tell whether every input segment was used. Input counts need not match across vendors. Their serializers, tool definitions, accounting conventions and tokenizers can differ. Compare [OpenAI's function calling contract](https://developers.openai.com/api/docs/guides/function-calling) and [Anthropic’s tool use contract](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use).

These are complementary experiments. The native clients talked to a local stub. The synthetic driver talked directly to real APIs. Neither exercised a forwarding proxy attached to live clients. No observed result establishes that a future relay preserves stream fidelity or satisfies any account’s governance requirements.
