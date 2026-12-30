/**
 * MCP Hub Type Definitions
 *
 * All hub-specific types from ADR-002 Section 1 (Data Model).
 * These types define the multi-agent coordination layer.
 */

import type {
  AssumptionChallenge,
  AssumptionRecord,
  DecisionRecord,
  OutcomeRecord,
} from './decision-types.js';

// =============================================================================
// 1.1 Agent Identity
// =============================================================================

export interface AgentIdentity {
  agentId: string;
  name: string;
  role: 'coordinator' | 'contributor';
  profile?: string; // SPEC-HUB-002: Agent profile name (e.g., 'MANAGER', 'DEBUGGER')
  clientInfo?: string;
  registeredAt: string; // ISO 8601
  /**
   * SPEC-HUB-003 c1: the authenticated principal that owns this agent — the
   * API key id or OAuth subject that created it. Present only in hosted
   * multi-tenant mode; absent in local fs mode, where the trust boundary is
   * the machine and identity is assertion-based.
   */
  ownerPrincipal?: string;
}

// =============================================================================
// 1.3 Workspace
// =============================================================================

export interface Workspace {
  id: string;
  name: string;
  description: string;
  createdBy: string; // agentId of coordinator
  mainSessionId: string;
  agents: WorkspaceAgent[];
  createdAt: string; // ISO 8601
  updatedAt: string;
}

export interface WorkspaceAgent {
  agentId: string;
  role: 'coordinator' | 'contributor';
  joinedAt: string;
  status: 'online' | 'offline';
  lastSeenAt: string;
  currentWork?: string; // Problem ID they're working on
}

// =============================================================================
// 1.4 Problem
// =============================================================================

export type ProblemStatus = 'open' | 'in-progress' | 'resolved' | 'closed';

export interface Problem {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  createdBy: string; // agentId
  assignedTo?: string; // agentId who claimed it
  status: ProblemStatus;
  /** Work label, often the agent's Git branch. */
  branchId?: string;
  /** Legacy wire field. New claims always use zero. */
  branchFromThought?: number;
  resolution?: string;
  dependsOn?: string[]; // Problem IDs this problem depends on
  parentId?: string; // Parent problem ID (sub-problem hierarchy)
  comments: Comment[];
  createdAt: string;
  updatedAt: string;
}

export interface Comment {
  id: string;
  agentId: string;
  content: string;
  createdAt: string;
}

// =============================================================================
// 1.5 Proposal
// =============================================================================

export type ProposalStatus = 'open' | 'reviewing' | 'approved' | 'merged' | 'rejected';

/** Proposal statuses that are still awaiting a merge decision. */
export const PENDING_PROPOSAL_STATUSES: ProposalStatus[] = ['open', 'reviewing', 'approved'];

export interface Proposal {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  createdBy: string; // agentId
  sourceBranch: string;
  problemId?: string;
  status: ProposalStatus;
  reviews: Review[];
  mergeThoughtNumber?: number;
  createdAt: string;
  updatedAt: string;
}

// =============================================================================
// 1.6 Review
// =============================================================================

/**
 * The review verdicts, as a value. Everything that publishes or validates the
 * vocabulary derives from this array rather than restating it: the catalog
 * schema and the tb SDK declaration both used to carry a hand-written list,
 * and both drifted to advertise a 'reject' that never existed while hiding
 * 'comment', which always did.
 */
export const REVIEW_VERDICTS = ['approve', 'request-changes', 'comment'] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export function isReviewVerdict(value: unknown): value is ReviewVerdict {
  return typeof value === 'string' && (REVIEW_VERDICTS as readonly string[]).includes(value);
}

export interface Review {
  id: string;
  proposalId: string;
  reviewerId: string; // agentId
  verdict: ReviewVerdict;
  reasoning: string;
  thoughtRefs?: number[];
  createdAt: string;
}

/**
 * The gate `mergeProposal` enforces: at least one 'approve' review. It is
 * deliberately the *only* definition of that gate — proposal status is
 * derived from it rather than tracked alongside it, so 'approved' can never
 * disagree with whether a merge will actually succeed.
 */
export function proposalHasApproval(reviews: Review[]): boolean {
  return reviews.some(r => r.verdict === 'approve');
}

/**
 * Status a not-yet-merged proposal takes once `reviews` are recorded. Note
 * that a later 'request-changes' does not undo an approval, because the merge
 * gate does not either; reporting otherwise would put the status back to
 * contradicting the operation it describes.
 */
export function statusAfterReview(reviews: Review[]): ProposalStatus {
  return proposalHasApproval(reviews) ? 'approved' : 'reviewing';
}

// =============================================================================
// 1.7 Consensus Marker
// =============================================================================

export interface ConsensusMarker {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  thoughtRef: number;
  branchId?: string;
  agreedBy: string[]; // agentIds
  createdAt: string;
}

// =============================================================================
// 1.8 Channel
// =============================================================================

export interface Channel {
  id: string;
  workspaceId: string;
  problemId: string;
  messages: ChannelMessage[];
}

export interface ChannelMessage {
  id: string;
  agentId: string;
  content: string;
  timestamp: string; // ISO 8601
  ref?: {
    sessionId?: string;
    thoughtNumber?: number;
    branchId?: string;
  };
}

// =============================================================================
// Hub Operation Types (from ADR Section 2)
// =============================================================================

export type HubOperation =
  // Identity
  | 'register'
  | 'whoami'
  // Workspaces
  | 'create_workspace'
  | 'join_workspace'
  | 'transfer_coordinator'
  | 'list_workspaces'
  | 'workspace_status'
  // Problems
  | 'create_problem'
  | 'claim_problem'
  | 'update_problem'
  | 'list_problems'
  // Proposals
  | 'create_proposal'
  | 'review_proposal'
  | 'merge_proposal'
  | 'list_proposals'
  // Consensus
  | 'mark_consensus'
  | 'endorse_consensus'
  | 'list_consensus'
  // Dependencies & Sub-problems
  | 'add_dependency'
  | 'remove_dependency'
  | 'ready_problems'
  | 'blocked_problems'
  | 'create_sub_problem'
  // Channels
  | 'post_message'
  | 'read_channel'
  | 'post_system_message'
  // Profiles (SPEC-HUB-002)
  | 'get_profile_prompt'
  // Agent Teams bootstrap
  | 'quick_join'
  | 'workspace_digest'
  // Decisions (hub-global epistemic ledger)
  | 'record_decision'
  | 'record_assumption'
  | 'challenge_assumption'
  | 'supersede_decision'
  | 'record_outcome'
  | 'consult_decisions'
  // Coordination (celld-backed workspaces only — RFC 0001)
  | 'declare_work_intent'
  | 'record_work_change'
  | 'list_impacts'
  | 'acknowledge_impact'
  | 'read_workspace_events';

// =============================================================================
// Progressive Disclosure Stages (from ADR Section 6)
// =============================================================================

export type DisclosureStage = 0 | 1 | 2;

/** Operations available at each disclosure stage */
export const STAGE_OPERATIONS: Record<DisclosureStage, HubOperation[]> = {
  0: ['register', 'list_workspaces', 'quick_join'],
  // transfer_coordinator sits at stage 1, with create/join_workspace, because
  // it needs a durable agent record and a workspaceId — not membership. Its
  // hosted-mode recovery path (SPEC-HUB-003 c6) is performed BY a non-member:
  // an agent whose principal owns the workspace creator but who has no
  // membership yet. Authorization lives in the workspace manager, which
  // checks coordinator role or owning principal explicitly.
  // The six decision operations sit here, not at stage 2, because the decision
  // ledger is hub-global like the agent registry: a decision about a repo
  // module has to be consultable from any workspace, and stage 2 would force a
  // workspaceId plus a membership check that no global store can answer.
  // Records carry an OPTIONAL workspaceId as context; it is not an access scope.
  1: [
    'whoami', 'create_workspace', 'join_workspace', 'transfer_coordinator', 'get_profile_prompt',
    'record_decision', 'record_assumption', 'challenge_assumption',
    'supersede_decision', 'record_outcome', 'consult_decisions',
  ],
  2: [
    'create_problem', 'claim_problem', 'update_problem', 'list_problems',
    'add_dependency', 'remove_dependency', 'ready_problems', 'blocked_problems', 'create_sub_problem',
    'create_proposal', 'review_proposal', 'merge_proposal', 'list_proposals',
    'mark_consensus', 'endorse_consensus', 'list_consensus',
    'post_message', 'read_channel', 'post_system_message',
    'workspace_status', 'workspace_digest',
    // Coordination (celld-backed workspaces only — RFC 0001). Stage 2 like
    // every other workspace-scoped operation: they need membership, checked
    // against the SAME workspaceId the cell is keyed on. On a filesystem
    // workspace the handler rejects them with OPERATION_REQUIRES_CELLD_BACKEND
    // before any storage call.
    'declare_work_intent', 'record_work_change', 'list_impacts',
    'acknowledge_impact', 'read_workspace_events',
  ],
};

// =============================================================================
// Hub Storage Interface Extension
// =============================================================================

/**
 * Storage operations needed by the hub layer.
 * Extends the existing ThoughtboxStorage with hub-specific persistence.
 *
 * Append-heavy children (reviews, endorsements, channel messages) have
 * dedicated append operations so concurrent writers on different server
 * instances never lose appends (SPEC-V1-INITIATIVE:c11). `save*` on the
 * parent aggregates must not be used to append children.
 */
export interface HubStorage {
  // Agent registry
  getAgents(): Promise<AgentIdentity[]>;
  saveAgent(agent: AgentIdentity): Promise<void>;
  getAgent(agentId: string): Promise<AgentIdentity | null>;

  // Workspace operations
  getWorkspace(workspaceId: string): Promise<Workspace | null>;
  saveWorkspace(workspace: Workspace): Promise<void>;
  listWorkspaces(): Promise<Workspace[]>;

  // Problem operations
  getProblem(workspaceId: string, problemId: string): Promise<Problem | null>;
  saveProblem(problem: Problem): Promise<void>;
  listProblems(workspaceId: string): Promise<Problem[]>;

  // Proposal operations
  getProposal(workspaceId: string, proposalId: string): Promise<Proposal | null>;
  saveProposal(proposal: Proposal): Promise<void>;
  listProposals(workspaceId: string): Promise<Proposal[]>;

  /**
   * Appends a review to a proposal and re-derives its status from the merge
   * gate via `statusAfterReview` — 'approved' once some review approves,
   * 'reviewing' otherwise. Concurrency-safe: concurrent appends from
   * different writers must all be retained.
   */
  appendReview(workspaceId: string, proposalId: string, review: Review): Promise<void>;

  // Consensus operations
  getConsensusMarker(workspaceId: string, markerId: string): Promise<ConsensusMarker | null>;
  saveConsensusMarker(marker: ConsensusMarker): Promise<void>;
  listConsensusMarkers(workspaceId: string): Promise<ConsensusMarker[]>;

  /**
   * Records an endorsement on a consensus marker. Idempotent per
   * (markerId, agentId); concurrent endorsements must all be retained.
   */
  appendEndorsement(workspaceId: string, markerId: string, agentId: string): Promise<void>;

  // Channel operations
  getChannel(workspaceId: string, problemId: string): Promise<Channel | null>;

  /**
   * Persists a channel at the address its reads use — `problemId`, the key
   * `getChannel` takes. `channel.id` must equal `channel.problemId`;
   * implementations throw on mismatch rather than writing a record whose
   * stored id disagrees with its address.
   */
  saveChannel(channel: Channel): Promise<void>;

  /**
   * Appends a message to a problem's channel and returns the channel's
   * message count after the append. Concurrent appends from different
   * writers must all be retained. Throws if the channel does not exist.
   */
  appendMessage(workspaceId: string, problemId: string, message: ChannelMessage): Promise<number>;

  // Decision ledger operations (hub-global, like the agent registry — no
  // workspaceId key anywhere below). There is deliberately no updateDecision
  // and no updateOutcome: a decision that turns out wrong is retired by
  // recording a NEW decision whose `supersedes` names it, and the original
  // file is never rewritten. The single in-place write is the additive
  // challenge append.
  getDecision(decisionId: string): Promise<DecisionRecord | null>;

  /** Create-time only — managers never rewrite a decision they have saved. */
  saveDecision(decision: DecisionRecord): Promise<void>;

  listDecisions(): Promise<DecisionRecord[]>;

  getAssumption(assumptionId: string): Promise<AssumptionRecord | null>;

  /** Create-time only; challenges arrive through appendAssumptionChallenge. */
  saveAssumption(assumption: AssumptionRecord): Promise<void>;

  listAssumptions(): Promise<AssumptionRecord[]>;

  /**
   * Appends a challenge to an assumption. Idempotent per challenge id;
   * concurrent challenges from different writers must all be retained — the
   * same contract as appendReview and appendEndorsement. Throws if the
   * assumption does not exist.
   */
  appendAssumptionChallenge(assumptionId: string, challenge: AssumptionChallenge): Promise<void>;

  /** Create-time only. Outcomes accumulate; none is ever edited. */
  saveOutcome(outcome: OutcomeRecord): Promise<void>;

  /** Every outcome in the ledger; consult filters by decisionId in the manager. */
  listOutcomes(): Promise<OutcomeRecord[]>;
}
