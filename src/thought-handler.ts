import { assertLinearThought } from "./persistence/storage.js";
import { PATTERNS_COOKBOOK } from "./resources/patterns-cookbook-content.js";
import {
  InMemoryStorage,
  SessionExporter,
  type ThoughtboxStorage,
  type Session,
  type SessionFilter,
  type ThoughtData as PersistentThoughtData,
} from "./persistence/index.js";
import {
  thoughtEmitter,
  type Thought as EmittedThought,
} from "./events/index.js";

export interface ThoughtData {
  thought: string;
  // SIL-102: thoughtNumber is now optional - server auto-assigns if omitted
  thoughtNumber?: number;
  // SIL-102: totalThoughts is now optional - defaults to thoughtNumber if omitted
  totalThoughts?: number;
  isRevision?: boolean;
  revisesThought?: number;
  needsMoreThoughts?: boolean;
  includeGuide?: boolean;
  nextThoughtNeeded: boolean;
  // Session metadata (used at thoughtNumber=1 for auto-create)
  sessionTitle?: string;
  sessionTags?: string[];
  // SIL-101: Verbose response mode - when false (default), return minimal response
  verbose?: boolean;
  // Operations mode: structured thought type for auditability filtering
  thoughtType?: 'reasoning' | 'decision_frame' | 'action_report' | 'belief_snapshot' | 'assumption_update' | 'context_snapshot' | 'progress' | 'action_receipt' | 'finding' | 'synthesis' | 'question' | 'conclusion';
  // AUDIT-001: Structured metadata fields (discriminated by thoughtType)
  confidence?: 'high' | 'medium' | 'low';
  options?: Array<{ label: string; selected: boolean; reason?: string }>;
  actionResult?: { success: boolean; reversible: 'yes' | 'no' | 'partial'; tool: string; target: string; sideEffects?: string[] };
  beliefs?: { entities: Array<{ name: string; state: string }>; constraints?: string[]; risks?: string[] };
  assumptionChange?: { text: string; oldStatus: string; newStatus: 'believed' | 'uncertain' | 'refuted'; trigger?: string; downstream?: number[] };
  contextData?: { toolsAvailable?: string[]; systemPromptHash?: string; modelId?: string; constraints?: string[]; dataSourcesAccessed?: string[] };
  progressData?: { task: string; status: 'pending' | 'in_progress' | 'done' | 'blocked'; note?: string };
  receiptData?: { toolName: string; expected: string; actual: string; match: boolean; residual?: string; durationMs?: number };
  // Multi-agent attribution (optional)
  agentId?: string;
  agentName?: string;
}

export class ThoughtHandler {
  private disableThoughtLogging: boolean;
  private patternsCookbook: string;

  // MCP session ID (ephemeral, per-connection isolation)
  private mcpSessionId: string | null = null;

  // Persistence layer
  private storage: ThoughtboxStorage;
  private currentSessionId: string | null = null;  // Reasoning session ID (persistent)
  private initialized: boolean = false;

  // Processing queue to serialize concurrent thought operations
  // Prevents race conditions when multiple thoughts arrive simultaneously
  private processingQueue: Promise<void> = Promise.resolve();

  constructor(
    disableThoughtLogging: boolean = false,
    storage?: ThoughtboxStorage,
    mcpSessionId?: string
  ) {
    this.disableThoughtLogging = disableThoughtLogging;
    this.mcpSessionId = mcpSessionId || null;
    // Use imported cookbook content (works for both STDIO and HTTP builds)
    this.patternsCookbook = PATTERNS_COOKBOOK;
    // Use provided storage or create default InMemoryStorage
    this.storage = storage || new InMemoryStorage();
  }

  /**
   * Get the MCP session ID (for client isolation in stateful mode)
   */
  getMcpSessionId(): string | null {
    return this.mcpSessionId;
  }

  /**
   * Initialize the persistence layer
   * Must be called before processing thoughts
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.storage.initialize();
    this.initialized = true;
  }

  /**
   * Get the current session ID (if any)
   */
  getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * List sessions with optional filtering
   */
  async listSessions(filter?: SessionFilter): Promise<Session[]> {
    return this.storage.listSessions(filter);
  }

  /**
   * Load an existing session (restores thought history)
   */
  async loadSession(sessionId: string) {
    const session = await this.storage.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found in database`);

    // Validate filesystem integrity before loading
    const integrity = await this.storage.validateSessionIntegrity(sessionId);
    if (!integrity.valid) {
      const errorDetails = integrity.errors.join('; ');
      throw new Error(
        `Cannot load session ${sessionId}: Filesystem corruption detected. ${errorDetails}\n\n` +
        `Recovery options:\n` +
        `1. Delete the corrupted session using the storage API\n` +
        `2. Manually inspect/repair files in the session directory\n` +
        `3. Start a new reasoning session`
      );
    }

    const position = await this.storage.getAppendPosition(sessionId);
    const lastThought = position.lastThoughtNumber
      ? await this.storage.getThought(sessionId, position.lastThoughtNumber)
      : null;
    const updated = await this.storage.updateSession(sessionId, { lastAccessedAt: new Date() });
    this.currentSessionId = sessionId;
    return { session: updated, lastThought, ...position };
  }

  /**
   * Export a reasoning session to filesystem as linked JSON
   * Public method for manual export via tool
   */
  async exportReasoningChain(
    sessionId: string,
    destination?: string
  ): Promise<{ path: string; session: Session; nodeCount: number }> {
    // Get session to verify it exists
    const session = await this.storage.getSession(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    // Get linked export data
    const exportData = await this.storage.toLinkedExport(sessionId);

    // Export to filesystem
    const exporter = new SessionExporter();
    const exportPath = await exporter.export(exportData, sessionId, destination);

    return {
      path: exportPath,
      session,
      nodeCount: exportData.nodes.length,
    };
  }

  private validateThoughtData(input: unknown): ThoughtData & { thoughtNumber: number; totalThoughts: number } {
    if (!input || typeof input !== "object") throw new Error("Expected a thought object");
    const data = input as Record<string, unknown>;
    assertLinearThought(data);

    if (!data.thought || typeof data.thought !== "string") {
      throw new Error("Invalid thought: must be a string");
    }
    // SIL-102: totalThoughts is now optional - if provided, must be a number
    if (data.totalThoughts !== undefined && typeof data.totalThoughts !== "number") {
      throw new Error("Invalid totalThoughts: when provided, must be a number");
    }
    if (typeof data.nextThoughtNeeded !== "boolean") {
      throw new Error("Invalid nextThoughtNeeded: must be a boolean");
    }

    // Resolve omitted numbers against storage after the session is selected.
    const thoughtNumber = (data.thoughtNumber as number | undefined) ?? 0;
    const totalThoughts = (data.totalThoughts as number | undefined) ?? thoughtNumber;

    // AUDIT-001: thoughtType defaults to 'reasoning' if not provided
    const thoughtType = (data.thoughtType as ThoughtData['thoughtType']) ?? 'reasoning';

    // AUDIT-001: Discriminated union validation
    this.validateStructuredFields(thoughtType, data);

    return {
      thought: data.thought,
      thoughtNumber,
      totalThoughts,
      nextThoughtNeeded: data.nextThoughtNeeded,
      isRevision: data.revisesThought !== undefined ? true : data.isRevision as boolean | undefined,
      revisesThought: data.revisesThought as number | undefined,
      needsMoreThoughts: data.needsMoreThoughts as boolean | undefined,
      includeGuide: data.includeGuide as boolean | undefined,
      // Session metadata
      sessionTitle: data.sessionTitle as string | undefined,
      sessionTags: data.sessionTags as string[] | undefined,
      // SIL-101: Verbose mode (default false)
      verbose: data.verbose as boolean | undefined,
      // Operations mode: structured thought type
      thoughtType,
      // AUDIT-001: Structured metadata fields
      confidence: data.confidence as ThoughtData['confidence'],
      options: data.options as ThoughtData['options'],
      actionResult: data.actionResult as ThoughtData['actionResult'],
      beliefs: data.beliefs as ThoughtData['beliefs'],
      assumptionChange: data.assumptionChange as ThoughtData['assumptionChange'],
      contextData: data.contextData as ThoughtData['contextData'],
      progressData: data.progressData as ThoughtData['progressData'],
      receiptData: data.receiptData as ThoughtData['receiptData'],
      // Multi-agent attribution
      agentId: data.agentId as string | undefined,
      agentName: data.agentName as string | undefined,
    };
  }

  /**
   * AUDIT-001: Validate structured fields based on thoughtType.
   * Each thoughtType requires specific metadata fields.
   */
  private validateStructuredFields(
    thoughtType: NonNullable<ThoughtData['thoughtType']>,
    data: Record<string, unknown>
  ): void {
    switch (thoughtType) {
      // reasoning and the inquiry-session types (finding, synthesis,
      // question, conclusion) carry no payload beyond the base `thought`
      // field, so they need no structured-field validation.
      case 'reasoning':
      case 'finding':
      case 'synthesis':
      case 'question':
      case 'conclusion':
        break;
      case 'decision_frame':
        this.validateDecisionFrame(data);
        break;
      case 'action_report':
        this.validateActionReport(data);
        break;
      case 'belief_snapshot':
        this.validateBeliefSnapshot(data);
        break;
      case 'assumption_update':
        this.validateAssumptionUpdate(data);
        break;
      case 'context_snapshot':
        this.validateContextSnapshot(data);
        break;
      case 'progress':
        this.validateProgress(data);
        break;
      case 'action_receipt':
        this.validateActionReceipt(data);
        break;
      default:
        throw new Error(
          `Unknown thoughtType: '${thoughtType as string}'. ` +
          "Valid types: reasoning, decision_frame, action_report, " +
          "belief_snapshot, assumption_update, context_snapshot, progress, " +
          "action_receipt, finding, synthesis, question, conclusion."
        );
    }
  }

  private validateDecisionFrame(data: Record<string, unknown>): void {
    const confidence = data.confidence as string | undefined;
    const validConfidence = ['high', 'medium', 'low'];
    if (!confidence || !validConfidence.includes(confidence)) {
      throw new Error(
        "decision_frame requires confidence ('high' | 'medium' | 'low')."
      );
    }
    const options = data.options as Array<Record<string, unknown>> | undefined;
    if (!options || !Array.isArray(options) || options.length === 0) {
      throw new Error(
        "decision_frame requires options (non-empty array)."
      );
    }
    const selectedCount = options.filter(o => o.selected === true).length;
    if (selectedCount !== 1) {
      throw new Error(
        "decision_frame options must have exactly one with selected: true."
      );
    }
  }

  private validateActionReport(data: Record<string, unknown>): void {
    const ar = data.actionResult as Record<string, unknown> | undefined;
    if (!ar || typeof ar !== 'object') {
      throw new Error("action_report requires actionResult object.");
    }
    if (typeof ar.success !== 'boolean') {
      throw new Error("action_report actionResult requires success (boolean).");
    }
    const validReversible = ['yes', 'no', 'partial'];
    if (!validReversible.includes(ar.reversible as string)) {
      throw new Error(
        "action_report actionResult requires reversible ('yes' | 'no' | 'partial')."
      );
    }
    if (!ar.tool || typeof ar.tool !== 'string') {
      throw new Error("action_report actionResult requires tool (non-empty string).");
    }
    if (!ar.target || typeof ar.target !== 'string') {
      throw new Error("action_report actionResult requires target (non-empty string).");
    }
  }

  private validateBeliefSnapshot(data: Record<string, unknown>): void {
    const beliefs = data.beliefs as Record<string, unknown> | undefined;
    if (!beliefs || typeof beliefs !== 'object') {
      throw new Error("belief_snapshot requires beliefs object.");
    }
    const entities = (beliefs as any).entities as unknown[] | undefined;
    if (!entities || !Array.isArray(entities) || entities.length === 0) {
      throw new Error(
        "belief_snapshot requires beliefs.entities (non-empty array)."
      );
    }
  }

  private validateAssumptionUpdate(data: Record<string, unknown>): void {
    const ac = data.assumptionChange as Record<string, unknown> | undefined;
    if (!ac || typeof ac !== 'object') {
      throw new Error("assumption_update requires assumptionChange object.");
    }
    const validStatuses = ['believed', 'uncertain', 'refuted'];
    if (!validStatuses.includes(ac.newStatus as string)) {
      throw new Error(
        "assumption_update requires assumptionChange.newStatus " +
        "('believed' | 'uncertain' | 'refuted')."
      );
    }
  }

  private validateContextSnapshot(data: Record<string, unknown>): void {
    const cd = data.contextData as unknown;
    if (cd === undefined || cd === null || typeof cd !== 'object') {
      throw new Error("context_snapshot requires contextData object.");
    }
  }

  private validateProgress(data: Record<string, unknown>): void {
    const pd = data.progressData as Record<string, unknown> | undefined;
    if (!pd || typeof pd !== 'object') {
      throw new Error("progress requires progressData object.");
    }
    if (!pd.task || typeof pd.task !== 'string') {
      throw new Error(
        "progress progressData requires task (non-empty string)."
      );
    }
    const validStatuses = ['pending', 'in_progress', 'done', 'blocked'];
    if (!validStatuses.includes(pd.status as string)) {
      throw new Error(
        "progress progressData requires status " +
        "('pending' | 'in_progress' | 'done' | 'blocked')."
      );
    }
  }

  private validateActionReceipt(data: Record<string, unknown>): void {
    const rd = data.receiptData as Record<string, unknown> | undefined;
    if (!rd || typeof rd !== 'object') {
      throw new Error("action_receipt requires receiptData object.");
    }
    if (!rd.toolName || typeof rd.toolName !== 'string') {
      throw new Error(
        "action_receipt receiptData requires toolName (non-empty string)."
      );
    }
    if (typeof rd.match !== 'boolean') {
      throw new Error(
        "action_receipt receiptData requires match (boolean)."
      );
    }
  }

  /**
   * Generate a readable session title from the first thought's content.
   * Extracts the first meaningful sentence/phrase, truncates to 80 chars.
   */
  private generateSessionTitle(thought: string): string {
    // Strip markdown formatting
    const cleaned = thought
      .replace(/[#*_`~\[\]()>]/g, '')
      .replace(/\n+/g, ' ')
      .trim();

    if (!cleaned) {
      return `Session ${new Date().toISOString().slice(0, 10)}`;
    }

    // Take first sentence (up to period, question mark, or newline)
    const firstSentence = cleaned.match(/^[^.!?\n]+[.!?]?/)?.[0] ?? cleaned;

    // Truncate to 80 chars at a word boundary
    if (firstSentence.length <= 80) {
      return firstSentence.trim();
    }

    const truncated = firstSentence.slice(0, 80);
    const lastSpace = truncated.lastIndexOf(' ');
    return (lastSpace > 40 ? truncated.slice(0, lastSpace) : truncated).trim() + '...';
  }

  private formatThought(thoughtData: ThoughtData): string {
    const {
      thoughtNumber,
      totalThoughts,
      thought,
      isRevision,
      revisesThought,
    } = thoughtData;

    let prefix = "";
    let context = "";

    if (isRevision) {
      prefix = "🔄 Revision";
      context = ` (revising thought ${revisesThought})`;
    } else {
      prefix = "💭 Thought";
      context = "";
    }

    const header = `${prefix} ${thoughtNumber}/${totalThoughts}${context}`;
    const border = "─".repeat(Math.max(header.length, thought.length) + 4);

    return `
┌${border}┐
│ ${header} │
├${border}┤
│ ${thought.padEnd(border.length - 2)} │
└${border}┘`;
  }

  public async processThought(input: unknown): Promise<{
    content: Array<any>;
    isError?: boolean;
  }> {
    // Serialize all thought processing through a promise queue
    // This prevents race conditions when concurrent requests arrive
    const currentQueue = this.processingQueue;

    // Create promise for THIS operation (doesn't retry on failure)
    const operation = currentQueue
      .catch(() => undefined) // Recover from previous failure
      .then(() => this._processThoughtImpl(input)); // Process THIS input

    // Update queue for next operation (ensure queue continues even if this fails)
    this.processingQueue = operation.then(() => undefined).catch(() => undefined);

    // Return result of THIS operation
    return operation;
  }

  private async _processThoughtImpl(input: unknown): Promise<{
    content: Array<any>;
    isError?: boolean;
  }> {
    try {
      const validatedInput = this.validateThoughtData(input);

      // If caller provides a sessionTitle while a session is active,
      // they intend to start a new session. Close the current one first.
      if (this.currentSessionId && validatedInput.sessionTitle) {
        this.currentSessionId = null;
      }

      // Create or resume session on first thought (if no session active)
      if (!this.currentSessionId) {
        const sessionId = this.mcpSessionId ?? undefined;
        let session = sessionId
          ? await this.storage.getSession(sessionId)
          : null;
        const isNewSession = !session;

        if (!session) {
          session = await this.storage.createSession({
            id: sessionId,
            title:
              validatedInput.sessionTitle ||
              this.generateSessionTitle(validatedInput.thought),
            tags: validatedInput.sessionTags || [],
          });
        }

        await this.storage.createRun({
          sessionId: session.id,
        });
        this.currentSessionId = session.id;

        if (isNewSession) {
          // Emit session started event (fire-and-forget)
          if (thoughtEmitter.hasListeners()) {
            try {
              thoughtEmitter.emitSessionStarted({
                session: {
                  id: session.id,
                  title: session.title,
                  tags: session.tags || [],
                  createdAt: session.createdAt.toISOString(),
                  status: 'active',
                },
              });
            } catch (e) {
              console.warn('[ThoughtEmitter] Session start emit failed:', e instanceof Error ? e.message : e);
            }
          }
        }
      }

      const session = await this.storage.getSession(this.currentSessionId);
      if (!session) {
        throw new Error(`Session ${this.currentSessionId} no longer exists. Please start a new session.`);
      }
      const goalForResponse = session.title;
      const { lastThoughtNumber, nextThoughtNumber, thoughtCount } = await this.storage.getAppendPosition(session.id);
      if (validatedInput.thoughtNumber < 1) validatedInput.thoughtNumber = nextThoughtNumber;
      validatedInput.totalThoughts = Math.max(validatedInput.totalThoughts, validatedInput.thoughtNumber);
      const thoughtHistoryLength = thoughtCount + 1;

      const thoughtData: PersistentThoughtData = {
        thought: validatedInput.thought,
        thoughtNumber: validatedInput.thoughtNumber,
        totalThoughts: validatedInput.totalThoughts,
        nextThoughtNeeded: validatedInput.nextThoughtNeeded,
        isRevision: validatedInput.isRevision,
        revisesThought: validatedInput.revisesThought,
        needsMoreThoughts: validatedInput.needsMoreThoughts,
        includeGuide: validatedInput.includeGuide,
        timestamp: new Date().toISOString(),
        // Operations mode: structured thought type (validated as required in validateThoughtData)
        thoughtType: validatedInput.thoughtType!,
        // AUDIT-001: Structured metadata fields
        confidence: validatedInput.confidence,
        options: validatedInput.options,
        actionResult: validatedInput.actionResult,
        beliefs: validatedInput.beliefs,
        assumptionChange: validatedInput.assumptionChange,
        contextData: validatedInput.contextData,
        progressData: validatedInput.progressData,
        receiptData: validatedInput.receiptData,
        // Multi-agent attribution (optional)
        agentId: validatedInput.agentId,
        agentName: validatedInput.agentName,
      };

      await this.storage.saveThought(session.id, thoughtData);

      // Fire-and-forget event emission
      // This block NEVER throws - failures are logged and swallowed
      if (thoughtEmitter.hasListeners()) {
        const thoughtId = `${session.id}-${validatedInput.thoughtNumber}`;

        const emittedThought: EmittedThought = {
          id: thoughtId,
          thoughtNumber: validatedInput.thoughtNumber,
          totalThoughts: validatedInput.totalThoughts,
          thought: validatedInput.thought,
          nextThoughtNeeded: validatedInput.nextThoughtNeeded,
          timestamp: thoughtData.timestamp,
          isRevision: validatedInput.isRevision,
          revisesThought: validatedInput.revisesThought,
          thoughtType: validatedInput.thoughtType,
          confidence: validatedInput.confidence,
          options: validatedInput.options,
          actionResult: validatedInput.actionResult,
          beliefs: validatedInput.beliefs,
          assumptionChange: validatedInput.assumptionChange,
          contextData: validatedInput.contextData,
        };

        const parentId = lastThoughtNumber
          ? `${this.currentSessionId}-${lastThoughtNumber}`
          : null;

        try {
          if (validatedInput.isRevision && validatedInput.revisesThought) {
            thoughtEmitter.emitThoughtRevised({
              sessionId: this.currentSessionId,
              thought: emittedThought,
              parentId,
              originalThoughtNumber: validatedInput.revisesThought,
            });
          } else {
            thoughtEmitter.emitThoughtAdded({
              sessionId: this.currentSessionId,
              thought: emittedThought,
              parentId,
            });
          }
        } catch (e) {
          // Swallow any errors - emission must never affect reasoning
          console.warn('[ThoughtEmitter] Emit failed:', e instanceof Error ? e.message : e);
        }
      }

      // End session when reasoning is complete
      if (!validatedInput.nextThoughtNeeded && this.currentSessionId) {
        // Transition session status to completed
        await this.storage.updateSession(this.currentSessionId, {
          status: 'completed',
        });
        await this.storage.endRunsForSession(this.currentSessionId);

        // AUDIT-003: Generate and durably persist audit manifest at session close.
        // Persisted before export so toLinkedExport includes it in the export file
        // (filesystem) and the session row carries it (Supabase).
        let auditManifest: import('./persistence/types.js').AuditManifest | undefined;
        try {
          const { generateAuditData, toAuditManifest } = await import('./audit/index.js');
          const allThoughts = await this.storage.getAllThoughts(this.currentSessionId);
          const auditData = generateAuditData(this.currentSessionId, allThoughts);
          auditManifest = toAuditManifest(auditData);
        } catch (err) {
          console.warn('[AUDIT-003] Manifest generation failed:', (err as Error).message);
        }
        if (auditManifest) {
          try {
            await this.storage.saveAuditManifest(this.currentSessionId, auditManifest);
          } catch (err) {
            // Persistence failed: drop the manifest so emitted events and the
            // closing response never advertise a manifest that storage doesn't hold.
            console.error(
              '[AUDIT-003] Manifest persistence failed, omitting manifest from session close:',
              (err as Error).message
            );
            auditManifest = undefined;
          }
        }

        // Emit session ended event (fire-and-forget)
        if (thoughtEmitter.hasListeners()) {
          try {
            thoughtEmitter.emitSessionEnded({
              sessionId: this.currentSessionId,
              finalThoughtCount: thoughtHistoryLength,
              auditManifest,
            });
          } catch (e) {
            console.warn('[ThoughtEmitter] Session end emit failed:', e instanceof Error ? e.message : e);
          }
        }

        // Session is durably persisted by storage; no legacy filesystem
        // double-write on close. Manual exports: tb.session.export(sessionId).
        const closingSessionId = this.currentSessionId;
        this.currentSessionId = null;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  thoughtNumber: validatedInput.thoughtNumber,
                  totalThoughts: validatedInput.totalThoughts,
                  nextThoughtNeeded: validatedInput.nextThoughtNeeded,
                  thoughtHistoryLength,
                  sessionId: null,
                  sessionClosed: true,
                  closedSessionId: closingSessionId,
                  ...(auditManifest && { auditManifest }),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (!this.disableThoughtLogging) {
        const formattedThought = this.formatThought(validatedInput);
        console.error(formattedThought);
      }

      // SIL-101: Check verbose flag - default is false (minimal response)
      const isVerbose = validatedInput.verbose === true;

      // SIL-101: Minimal response mode (default)
      // When verbose is false, return only essential fields for token efficiency.
      // ADR-EPI-01 / M1-stripped: include the session title as `goal` so every
      // thought response echoes the working goal back to the agent. Adds <30
      // tokens; closes the working-memory + goal-stability bottlenecks (B1, B5).
      if (!isVerbose) {
        const minimalPayload: Record<string, unknown> = {
          thoughtNumber: validatedInput.thoughtNumber,
          sessionId: this.currentSessionId,
        };
        if (goalForResponse) minimalPayload.goal = goalForResponse;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(minimalPayload, null, 2),
            },
          ],
        };
      }

      // SIL-101: Verbose response mode - full response with all fields
      // Build response content array
      const verbosePayload: Record<string, unknown> = {
        thoughtNumber: validatedInput.thoughtNumber,
        totalThoughts: validatedInput.totalThoughts,
        nextThoughtNeeded: validatedInput.nextThoughtNeeded,
        thoughtType: validatedInput.thoughtType,
        thoughtHistoryLength,
        sessionId: this.currentSessionId,
      };
      if (goalForResponse) verbosePayload.goal = goalForResponse;
      if (validatedInput.confidence) verbosePayload.confidence = validatedInput.confidence;
      if (validatedInput.options) verbosePayload.options = validatedInput.options;
      if (validatedInput.actionResult) verbosePayload.actionResult = validatedInput.actionResult;
      if (validatedInput.beliefs) verbosePayload.beliefs = validatedInput.beliefs;
      if (validatedInput.assumptionChange) verbosePayload.assumptionChange = validatedInput.assumptionChange;
      if (validatedInput.progressData) verbosePayload.progressData = validatedInput.progressData;
      if (validatedInput.receiptData) verbosePayload.receiptData = validatedInput.receiptData;
      if (validatedInput.agentId) verbosePayload.agentId = validatedInput.agentId;
      if (validatedInput.agentName) verbosePayload.agentName = validatedInput.agentName;
      if (validatedInput.isRevision) verbosePayload.isRevision = validatedInput.isRevision;
      if (validatedInput.revisesThought) verbosePayload.revisesThought = validatedInput.revisesThought;

      const content: Array<any> = [
        {
          type: "text",
          text: JSON.stringify(verbosePayload, null, 2),
        },
      ];

      // Include patterns cookbook as embedded resource when:
      // 1. At the start (thoughtNumber === 1)
      // 2. At the end (thoughtNumber === totalThoughts)
      // 3. On-demand (includeGuide === true)
      const shouldIncludeGuide =
        validatedInput.thoughtNumber === 1 ||
        validatedInput.thoughtNumber === validatedInput.totalThoughts ||
        validatedInput.includeGuide === true;

      if (shouldIncludeGuide) {
        content.push({
          type: "resource",
          resource: {
            uri: "thoughtbox://patterns-cookbook",
            title: "Thoughtbox Patterns Cookbook",
            mimeType: "text/markdown",
            text: this.patternsCookbook,
            annotations: {
              audience: ["assistant"],
              priority: 0.9,
            },
          },
        });
      }

      return { content };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: error instanceof Error ? error.message : String(error),
                status: "failed",
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
  }
}
