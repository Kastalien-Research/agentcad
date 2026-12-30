/**
 * Hub Handler — Central dispatcher with hub-internal stage gating (0/1/2) and workspace isolation
 *
 * ADR-002 Sections 2, 6, and 7
 */

import type { HubStorage, HubOperation, DisclosureStage } from './hub-types.js';
import {
  isReviewVerdict,
  PENDING_PROPOSAL_STATUSES,
  REVIEW_VERDICTS,
  STAGE_OPERATIONS,
} from './hub-types.js';
import { createIdentityManager } from './identity.js';
import { createWorkspaceManager } from './workspace.js';
import { createProblemsManager } from './problems.js';
import { createProposalsManager } from './proposals.js';
import { createConsensusManager } from './consensus.js';
import { createChannelsManager } from './channels.js';
import { createDecisionsManager } from './decisions.js';
import { EXPECTATION_ASSESSMENTS, isExpectationAssessment } from './decision-types.js';
import { getProfilePromptContent, isValidProfile } from './profiles-registry.js';
import { AGENT_ID_GUIDANCE, AGENT_ID_REQUIRED_ERROR } from './identity-resolver.js';
import type { ThoughtStoreForWorkspace } from './workspace.js';

type ThoughtStore = ThoughtStoreForWorkspace & {
  saveThought(sessionId: string, thought: any): Promise<void>;
  getThought(sessionId: string, thoughtNumber: number): Promise<any>;
  getThoughtCount(sessionId: string): Promise<number>;
};

/**
 * Hub events surfaced to the caller's onEvent sink.
 *
 * This union must stay in parity with `HubEventType` in src/events/types.ts —
 * `pnpm check:event-types` fails the build when it drifts.
 *
 * `workspaceId` is `'*'` for events that precede workspace membership
 * (agent_registered); the event stream delivers those to every client.
 */
export interface HubEvent {
  type: 'problem_created' | 'problem_status_changed' | 'message_posted' | 'proposal_created' | 'proposal_merged' | 'consensus_marked' | 'workspace_created' | 'agent_registered' | 'workspace_joined' | 'problem_claimed' | 'proposal_reviewed' | 'decision_recorded' | 'decision_superseded' | 'assumption_recorded' | 'assumption_challenged' | 'outcome_recorded' | 'work_intent_declared' | 'work_change_recorded' | 'impact_detected' | 'impact_responded' | 'impact_withdrawn' | 'impact_acknowledged' | 'notice_delivery_recorded';
  workspaceId: string;
  data: Record<string, unknown>;
}

export interface HubHandler {
  /**
   * `agentId` is the identity the request already resolved to (see
   * identity-resolver.ts) — null only for the identity-minting stage-0
   * operations. `requestPrincipal` is the authenticated principal of the
   * request in hosted multi-tenant mode; it is what register/quick_join
   * stamp onto new records (c1) and what the transfer_coordinator recovery
   * path checks (c6). Local fs mode leaves it undefined.
   */
  handle(
    agentId: string | null,
    operation: string,
    args: Record<string, any>,
    requestPrincipal?: string,
  ): Promise<unknown>;
}

export interface HubHandlerOptions {
  /**
   * Hosted multi-tenant deployment: bind new agents to the authenticated
   * principal and honour the owning-principal transfer path. Local fs mode
   * (the only mode wired today) leaves this false.
   */
  hostedMode?: boolean;
}

function getDisclosureStage(operation: string): DisclosureStage {
  if ((STAGE_OPERATIONS[0] as string[]).includes(operation)) return 0;
  if ((STAGE_OPERATIONS[1] as string[]).includes(operation)) return 1;
  return 2;
}

/**
 * The five coordination operations (RFC 0001) exist only on celld-backed
 * workspaces — this filesystem HubHandler has no cell, so every one of them
 * is refused here before any storage or manager call runs. `src/hub` must
 * not import `src/celld` (an architecture test enforces this), so the error
 * carries the stable code and retryability as plain properties rather than a
 * shared celld error class.
 */
function celldBackendRequiredError(operation: string): Error {
  const err = new Error(
    `[OPERATION_REQUIRES_CELLD_BACKEND] '${operation}' is a coordination operation ` +
      "(RFC 0001) that only runs on a celld-backed workspace. This workspace uses " +
      "filesystem storage — create it with backend: 'celld' to use this operation.",
  );
  return Object.assign(err, { code: 'OPERATION_REQUIRES_CELLD_BACKEND', retryable: false });
}

/** Operations that require workspace membership check */
const WORKSPACE_OPERATIONS = new Set<string>(STAGE_OPERATIONS[2]);

export function createHubHandler(
  storage: HubStorage,
  thoughtStore: ThoughtStore,
  onEvent?: (event: HubEvent) => void,
  options?: HubHandlerOptions,
): HubHandler {
  const hostedMode = options?.hostedMode ?? false;
  const identity = createIdentityManager(storage);
  const workspace = createWorkspaceManager(storage, thoughtStore);
  const problems = createProblemsManager(storage, thoughtStore);
  const proposals = createProposalsManager(storage, thoughtStore);
  const consensus = createConsensusManager(storage);
  const channels = createChannelsManager(storage);
  const decisions = createDecisionsManager(storage);

  function emit(event: HubEvent): void {
    if (onEvent) onEvent(event);
  }

  return {
    async handle(agentId, operation, args, requestPrincipal) {
      const requiredStage = getDisclosureStage(operation);
      // Principal binding is a hosted-mode concept; in local fs mode the
      // field never reaches a record even if a caller supplies one (c1).
      const ownerPrincipal = hostedMode ? requestPrincipal : undefined;

      // Stage 0: register, list_workspaces, quick_join — no agent needed
      if (requiredStage === 0) {
        if (operation === 'register') {
          const reg = await identity.register({ ...(args as any), ownerPrincipal });
          emit({
            type: 'agent_registered',
            workspaceId: '*',
            data: {
              agentId: reg.agentId,
              name: reg.name,
              ...(args?.profile ? { profile: args.profile } : {}),
            },
          });
          // The handle IS the identity now that resolution is per-request, so
          // the response says what to do with it (SPEC-HUB-003 c5).
          return { ...reg, guidance: AGENT_ID_GUIDANCE };
        }
        if (operation === 'list_workspaces') {
          return workspace.listWorkspaces();
        }
        if (operation === 'quick_join') {
          if (!args || typeof args !== 'object') {
            throw new Error('quick_join requires args object with name and workspaceId');
          }
          const { name, workspaceId: wsId, profile, clientInfo } = args as {
            name?: string; workspaceId?: string; profile?: string; clientInfo?: string;
          };
          if (!name) throw new Error('quick_join requires name');
          if (!wsId) throw new Error('quick_join requires workspaceId');

          // An identity the caller already holds is never silently replaced.
          // Registering unconditionally here minted an orphan agent under the
          // caller's own name, joined THAT, and returned success describing an
          // agent the caller is not — every later call then failed "Not a
          // member of this workspace" (docs/known-issues.md #1). Same name →
          // reuse the identity this request resolved to. A DIFFERENT name is
          // the sanctioned multi-agent flow (a coordinator minting sub-agents
          // it drives via explicit agentId): still mint, but say in the result
          // which agentId is which, so the trap is visible.
          const existing = agentId ? await identity.getAgent(agentId) : null;
          const reused = existing !== null && existing.name === name;

          // The reuse path must not become a validation bypass: a supplied
          // profile is checked exactly as register checks it, and supplied
          // profile/clientInfo are persisted onto the existing agent rather
          // than silently dropped (Greptile P1/P2 on the fix PR).
          if (reused && (profile !== undefined || clientInfo !== undefined)) {
            if (profile !== undefined && !isValidProfile(profile)) {
              const validProfiles = ['MANAGER', 'ARCHITECT', 'DEBUGGER', 'SECURITY', 'RESEARCHER', 'REVIEWER'];
              throw new Error(`Invalid profile '${profile}'. Valid profiles: ${validProfiles.join(', ')}`);
            }
            const updated = {
              ...existing,
              ...(profile !== undefined ? { profile } : {}),
              ...(clientInfo !== undefined ? { clientInfo } : {}),
            };
            await storage.saveAgent(updated);
          }

          const reg = reused
            ? existing
            : await identity.register({ name, clientInfo, profile, ownerPrincipal });
          if (!reused) {
            emit({
              type: 'agent_registered',
              workspaceId: '*',
              data: {
                agentId: reg.agentId,
                name: reg.name,
                ...(profile ? { profile } : {}),
              },
            });
          }

          // 2. Join workspace
          const joinResult = await workspace.joinWorkspace(reg.agentId, { workspaceId: wsId });
          emit({
            type: 'workspace_joined',
            workspaceId: wsId,
            data: { agentId: reg.agentId, name: reg.name, workspaceId: wsId },
          });

          return {
            agentId: reg.agentId,
            name: reg.name,
            role: reg.role,
            workspace: joinResult.workspace,
            problems: joinResult.problems,
            proposals: joinResult.proposals,
            guidance: AGENT_ID_GUIDANCE,
            ...(existing && !reused
              ? {
                  note:
                    `Registered a NEW agent '${reg.name}' (${reg.agentId}). The identity ` +
                    `this call resolved to, '${existing.name}' (${existing.agentId}), is ` +
                    `unchanged and still exists. Every hub call acts as the agentId it ` +
                    `carries, so pass agentId: '${reg.agentId}' to act as the new agent.`,
                }
              : {}),
          };
        }
      }

      // Stage 1+: the call must name a durable agent. Identity is per-request,
      // so the failure is "you did not say who you are", not "you have not
      // registered in this connection" — the caller may well hold an agentId
      // already (SPEC-HUB-003 c5).
      if (!agentId) {
        throw new Error(AGENT_ID_REQUIRED_ERROR);
      }

      const agent = await identity.getAgent(agentId);
      if (!agent) {
        throw new Error(
          `Unknown agent '${agentId}': no durable agent record exists. ` +
            'Register to mint one, then record and reuse the returned agentId.',
        );
      }

      // Stage 1: registered but may not need workspace
      if (requiredStage === 1) {
        if (operation === 'whoami') {
          return identity.whoami(agentId);
        }
        if (operation === 'create_workspace') {
          const result = await workspace.createWorkspace(agentId, args as any);
          emit({
            type: 'workspace_created',
            workspaceId: result.workspaceId,
            data: {
              workspaceId: result.workspaceId,
              name: args.name,
              createdBy: agentId
            }
          });
          return result;
        }
        if (operation === 'join_workspace') {
          const joinResult = await workspace.joinWorkspace(agentId, args as any);
          emit({
            type: 'workspace_joined',
            workspaceId: joinResult.workspace.id,
            data: {
              agentId,
              name: agent.name,
              workspaceId: joinResult.workspace.id,
            },
          });
          return joinResult;
        }
        if (operation === 'transfer_coordinator') {
          const { workspaceId, toAgentId } = args as {
            workspaceId?: string; toAgentId?: string;
          };
          if (!workspaceId) throw new Error('transfer_coordinator requires workspaceId');
          if (!toAgentId) throw new Error('transfer_coordinator requires toAgentId');
          return workspace.transferCoordinator(
            agentId,
            { workspaceId, toAgentId },
            { hostedMode, requestPrincipal },
          );
        }
        if (operation === 'get_profile_prompt') {
          const profileName = args.profile as string | undefined;
          if (!profileName) {
            throw new Error('Profile name is required. Pass { profile: "MANAGER" | "ARCHITECT" | "DEBUGGER" | "SECURITY" | "RESEARCHER" | "REVIEWER" }');
          }
          const content = getProfilePromptContent(profileName);
          if (!content) {
            throw new Error(`Unknown profile '${profileName}'. Available profiles: MANAGER, ARCHITECT, DEBUGGER, SECURITY, RESEARCHER, REVIEWER`);
          }
          return content;
        }

        // Decision ledger. Stage 1 because the store is hub-global: there is
        // no workspaceId to check membership against, and the optional
        // workspaceId these records carry is context, not an access scope.
        // Referential checks (assumption ids, decision ids, slug uniqueness,
        // double supersession) live in the manager, which can see storage;
        // what belongs here is argument presence and the enum guard.
        if (operation === 'record_decision') {
          if (!args?.scope) throw new Error('record_decision requires scope (the module or path the decision governs)');
          if (!args.statement) throw new Error('record_decision requires statement');
          if (!args.rationale) throw new Error('record_decision requires rationale');
          const recorded = await decisions.recordDecision(agentId, args as any);
          emit({ type: 'decision_recorded', workspaceId: recorded.decision.workspaceId ?? '*', data: {
            decisionId: recorded.decisionId,
            scope: recorded.decision.scope,
            statement: recorded.decision.statement,
            decidedBy: agentId,
            ...(recorded.decision.slug ? { slug: recorded.decision.slug } : {}),
          } });
          return recorded;
        }
        if (operation === 'record_assumption') {
          if (!args?.statement) throw new Error('record_assumption requires statement');
          const recorded = await decisions.recordAssumption(agentId, args as any);
          emit({ type: 'assumption_recorded', workspaceId: '*', data: {
            assumptionId: recorded.assumptionId,
            statement: recorded.assumption.statement,
            proposedBy: agentId,
            ...(recorded.assumption.scope ? { scope: recorded.assumption.scope } : {}),
          } });
          return recorded;
        }
        if (operation === 'challenge_assumption') {
          if (!args?.assumptionId) throw new Error('challenge_assumption requires assumptionId');
          if (!args.reason) throw new Error('challenge_assumption requires reason');
          const challenged = await decisions.challengeAssumption(agentId, args as any);
          emit({ type: 'assumption_challenged', workspaceId: '*', data: {
            assumptionId: args.assumptionId,
            challengeId: challenged.challengeId,
            reason: args.reason,
            challengedBy: agentId,
          } });
          return challenged;
        }
        if (operation === 'supersede_decision') {
          if (!args?.supersedes) throw new Error('supersede_decision requires supersedes (the id of the decision being retired)');
          if (!args.statement) throw new Error('supersede_decision requires statement');
          if (!args.rationale) throw new Error('supersede_decision requires rationale');
          const superseded = await decisions.supersedeDecision(agentId, args as any);
          emit({ type: 'decision_superseded', workspaceId: superseded.decision.workspaceId ?? '*', data: {
            decisionId: superseded.decisionId,
            supersededId: superseded.supersededId,
            scope: superseded.decision.scope,
            statement: superseded.decision.statement,
            decidedBy: agentId,
          } });
          return superseded;
        }
        if (operation === 'record_outcome') {
          if (!args?.decisionId) throw new Error('record_outcome requires decisionId');
          if (!args.kind) throw new Error('record_outcome requires kind');
          if (!args.data || typeof args.data !== 'object') {
            throw new Error('record_outcome requires data — an object of raw observed facts, not a verdict');
          }
          // Same laundering hazard as review_proposal: `args` is untyped and
          // the cast below hides an out-of-union value, which would then read
          // as "not a contradiction" and silently never raise the health flag.
          if (args.expectationAssessment !== undefined && !isExpectationAssessment(args.expectationAssessment)) {
            throw new Error(
              `Invalid expectationAssessment '${String(args.expectationAssessment)}'. ` +
                `Valid assessments: ${EXPECTATION_ASSESSMENTS.join(', ')}`,
            );
          }
          const observed = await decisions.recordOutcome(agentId, args as any);
          emit({ type: 'outcome_recorded', workspaceId: '*', data: {
            outcomeId: observed.outcomeId,
            decisionId: observed.outcome.decisionId,
            kind: observed.outcome.kind,
            observedBy: agentId,
            ...(observed.outcome.expectationAssessment
              ? { expectationAssessment: observed.outcome.expectationAssessment }
              : {}),
          } });
          return observed;
        }
        if (operation === 'consult_decisions') {
          if (!args?.scope) throw new Error('consult_decisions requires scope (the module or path to consult)');
          return decisions.consultDecisions(args as any);
        }
      }

      // Stage 2: must be in a workspace
      if (requiredStage === 2) {
        const workspaceId = args.workspaceId as string;
        if (!workspaceId) {
          throw new Error("Join a workspace first via the hub 'join_workspace' operation with a workspaceId.");
        }

        // Check workspace membership — distinguish "no workspace at all" from "wrong workspace"
        const isMember = await workspace.isAgentInWorkspace(agentId, workspaceId);
        if (!isMember) {
          // Check if the agent is in ANY workspace
          const allWorkspaces = await storage.listWorkspaces();
          const inAny = allWorkspaces.some(ws => ws.agents.some(a => a.agentId === agentId));
          if (!inAny) {
            throw new Error("Join a workspace first via the hub 'join_workspace' operation with a workspaceId.");
          }
          throw new Error('Not a member of this workspace');
        }

        // Dispatch to appropriate manager
        let result: unknown;
        switch (operation) {
          case 'create_problem':
            result = await problems.createProblem(agentId, args as any);
            emit({ type: 'problem_created', workspaceId, data: {
              problemId: (result as any).problemId,
              title: args.title,
              description: args.description,
              createdBy: agentId,
            } });
            return result;
          case 'claim_problem': {
            const claimArgs = args as { workspaceId: string; problemId: string; branchId?: string };
            // Auto-generate branch name if not provided
            if (!claimArgs.branchId) {
              const agent = await storage.getAgent(agentId);
              const agentSlug = (agent?.name ?? agentId ?? 'unknown').toLowerCase().replace(/[^a-z0-9-]/g, '-');
              claimArgs.branchId = `${agentSlug}/${claimArgs.problemId}`;
            }
            result = await problems.claimProblem(agentId, claimArgs as any);
            emit({ type: 'problem_claimed', workspaceId, data: {
              problemId: claimArgs.problemId,
              agentId,
              ...(claimArgs.branchId ? { branchId: claimArgs.branchId } : {}),
            } });
            return result;
          }
          case 'update_problem': {
            const prevProblem = await storage.getProblem(workspaceId, args.problemId);
            const previousStatus = prevProblem?.status;
            result = await problems.updateProblem(agentId, args as any);
            const updatedProblem = (result as any).problem;
            emit({ type: 'problem_status_changed', workspaceId, data: {
              problemId: updatedProblem.id,
              status: updatedProblem.status,
              previousStatus,
              title: updatedProblem.title,
            } });
            return result;
          }
          case 'list_problems':
            return problems.listProblems(args as any);
          case 'add_dependency':
            return problems.addDependency(agentId, args as any);
          case 'remove_dependency':
            return problems.removeDependency(agentId, args as any);
          case 'ready_problems':
            return problems.readyProblems(args as any);
          case 'blocked_problems':
            return problems.blockedProblems(args as any);
          case 'create_sub_problem':
            return problems.createSubProblem(agentId, args as any);
          case 'create_proposal':
            result = await proposals.createProposal(agentId, args as any);
            emit({ type: 'proposal_created', workspaceId, data: {
              proposalId: (result as any).proposalId,
              title: args.title,
              description: args.description,
              sourceBranch: args.sourceBranch,
              problemId: args.problemId,
            } });
            return result;
          case 'review_proposal':
            // `args` is untyped here and the cast below launders it, so an
            // out-of-union verdict used to reach storage and then read as
            // "not an approval" — indistinguishable from request-changes.
            if (!isReviewVerdict(args.verdict)) {
              throw new Error(
                `Invalid verdict '${String(args.verdict)}'. Valid verdicts: ${REVIEW_VERDICTS.join(', ')}`,
              );
            }
            result = await proposals.reviewProposal(agentId, args as any);
            emit({ type: 'proposal_reviewed', workspaceId, data: {
              proposalId: args.proposalId,
              verdict: args.verdict,
              agentId,
            } });
            return result;
          case 'merge_proposal': {
            result = await proposals.mergeProposal(agentId, args as any);
            const mergedProposal = (result as any).proposal;
            emit({ type: 'proposal_merged', workspaceId, data: {
              proposalId: mergedProposal.id,
              title: mergedProposal.title,
              mergedBy: agentId,
            } });
            return result;
          }
          case 'list_proposals':
            return proposals.listProposals(args as any);
          case 'mark_consensus': {
            result = await consensus.markConsensus(agentId, args as any);
            const marker = (result as any).marker;
            emit({ type: 'consensus_marked', workspaceId, data: {
              markerId: marker.id,
              name: marker.name,
              description: marker.description,
              thoughtRef: marker.thoughtRef,
            } });
            return result;
          }
          case 'endorse_consensus':
            return consensus.endorseConsensus(agentId, args as any);
          case 'list_consensus':
            return consensus.listConsensus(args as any);
          case 'post_message': {
            const msgContent = typeof args.content === 'string' ? args.content.slice(0, 200) : '';
            result = await channels.postMessage(agentId, args as any);
            emit({ type: 'message_posted', workspaceId, data: {
              messageId: (result as any).messageId,
              problemId: args.problemId,
              content: msgContent,
              agentId,
            } });
            return result;
          }
          case 'read_channel':
            return channels.readChannel(args as any);
          case 'post_system_message': {
            const sysMsgContent = typeof args.content === 'string' ? args.content.slice(0, 200) : '';
            result = await channels.postSystemMessage(args as any);
            emit({ type: 'message_posted', workspaceId, data: {
              messageId: (result as any).messageId,
              problemId: args.problemId,
              content: sysMsgContent,
              agentId: 'system',
              system: true,
            } });
            return result;
          }
          case 'workspace_status':
            return workspace.workspaceStatus(args as any);
          case 'workspace_digest': {
            const ws = await storage.getWorkspace(workspaceId);
            if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);

            const allAgents = await storage.getAgents();
            const wsProblems = await storage.listProblems(workspaceId);
            const wsProposals = await storage.listProposals(workspaceId);

            const agentDigests = ws.agents.map(wa => {
              const agentInfo = allAgents.find(a => a.agentId === wa.agentId);
              return {
                agentId: wa.agentId,
                name: agentInfo?.name ?? 'unknown',
                role: wa.role,
                status: wa.status,
                currentWork: wa.currentWork,
                profile: agentInfo?.profile,
              };
            });

            const pendingProposals = wsProposals
              .filter(p => PENDING_PROPOSAL_STATUSES.includes(p.status))
              .map(p => ({
                id: p.id,
                title: p.title,
                createdBy: p.createdBy,
                status: p.status,
                reviewCount: p.reviews.length,
              }));

            const problemSummary = {
              total: wsProblems.length,
              open: wsProblems.filter(p => p.status === 'open').length,
              inProgress: wsProblems.filter(p => p.status === 'in-progress').length,
              resolved: wsProblems.filter(p => p.status === 'resolved').length,
              closed: wsProblems.filter(p => p.status === 'closed').length,
            };

            return {
              workspaceId,
              workspaceName: ws.name,
              agents: agentDigests,
              pendingProposals,
              problemSummary,
            };
          }
          // Coordination (celld-backed workspaces only — RFC 0001). This
          // handler has no cell: each operation throws immediately,
          // before any storage or manager call, on every filesystem
          // workspace regardless of args.
          case 'declare_work_intent':
          case 'record_work_change':
          case 'list_impacts':
          case 'record_delivery':
          case 'acknowledge_impact':
          case 'read_workspace_events':
            throw celldBackendRequiredError(operation);
          default:
            throw new Error(`Unknown operation: ${operation}`);
        }
      }

      throw new Error(`Unknown operation: ${operation}`);
    },
  };
}
