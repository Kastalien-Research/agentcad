/**
 * InMemoryStorage Implementation
 *
 * Simple in-memory storage for Thoughtbox persistence.
 * Data lives for the lifetime of the server process.
 * 
 * This replaces the SQLite + filesystem hybrid approach for simplicity.
 */

import { randomUUID } from 'crypto';
import type {
  ThoughtboxStorage,
  Config,
  Session,
  Run,
  CreateSessionParams,
  CreateRunParams,
  SessionFilter,
  ThoughtData,
  IntegrityValidationResult,
  ThoughtNode,
  ThoughtNodeId,
  SessionExport,
  NewThought,
  AuditManifest,
} from './types.js';
import { describeRevisions } from './revision-metadata.js';
import { formatSession } from './session-archive.js';

/** Reject old requests before they can be mistaken for an append to the main session. */
export function assertLinearThought(input: { thoughtNumber?: unknown; revisesThought?: unknown }): void {
  if ('branchId' in input || 'branchFromThought' in input) {
    throw new Error(
      'Reasoning branches are retired. Remove branchId and branchFromThought. ' +
      'Use a new thought for an alternative or revisesThought for a correction.'
    );
  }
  for (const key of ['thoughtNumber', 'revisesThought'] as const) {
    const number = input[key];
    if (number !== undefined && (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)) {
      throw new Error(`Invalid ${key}: expected a positive integer`);
    }
  }
}

export class LinkedThoughtStore {
  private nodes = new Map<ThoughtNodeId, ThoughtNode>();
  private sessionIndex = new Map<string, {
    ids: Set<ThoughtNodeId>;
    last: ThoughtNode | null;
    highestNumber: number;
  }>();
  private revisedByIndex = new Map<ThoughtNodeId, Set<ThoughtNodeId>>();

  clearSession(sessionId: string): void {
    for (const id of this.sessionIndex.get(sessionId)?.ids ?? []) {
      const parent = this.nodes.get(id)?.revisesNode;
      if (parent) {
        const revisions = this.revisedByIndex.get(parent);
        revisions?.delete(id);
        if (!revisions?.size) this.revisedByIndex.delete(parent);
      }
      this.nodes.delete(id);
    }
    this.sessionIndex.delete(sessionId);
  }

  /** Prepare a main node without publishing it to readers before a disk write succeeds. */
  createNode(sessionId: string, data: NewThought): ThoughtNode {
    assertLinearThought(data);
    const id = `${sessionId}:${data.thoughtNumber}`;
    if (this.nodes.has(id)) throw new Error(`Thought ${id} already exists. Use a new thought number.`);
    const parent = data.revisesThought ? this.getThoughtByNumber(sessionId, data.revisesThought) : null;
    if (data.revisesThought && !parent) {
      throw new Error(`Thought ${data.revisesThought} not found in session ${sessionId}`);
    }
    return {
      id,
      data,
      prev: this.sessionIndex.get(sessionId)?.last?.id ?? null,
      next: [],
      revisesNode: parent?.id ?? null,
      branchOrigin: null,
      branchId: null,
    };
  }

  addNode(sessionId: string, data: NewThought): ThoughtNode {
    const node = this.createNode(sessionId, data);
    this.loadNodes(sessionId, [node]);
    return node;
  }

  /** A batch can be one write, a fresh session, or another client's appends. */
  loadNodes(sessionId: string, nodes: ThoughtNode[]): void {
    const index = this.sessionIndex.get(sessionId) ?? {
      ids: new Set<ThoughtNodeId>(), last: null, highestNumber: 0,
    };
    this.sessionIndex.set(sessionId, index);
    const parents = new Set<ThoughtNodeId>();
    const added = nodes.filter(node => !index.ids.has(node.id));
    for (const node of added) {
      index.ids.add(node.id);
      this.nodes.set(node.id, node);
      if (!node.branchId) {
        index.highestNumber = Math.max(index.highestNumber, node.data.thoughtNumber);
        if (node.prev) parents.add(node.prev);
      }
      if (node.revisesNode) {
        const revisions = this.revisedByIndex.get(node.revisesNode) ?? new Set<ThoughtNodeId>();
        revisions.add(node.id);
        this.revisedByIndex.set(node.revisesNode, revisions);
      }
    }

    // The manifest lists filenames in number order, which can differ from
    // write order. Resolve prev only after the entire batch is available.
    for (const node of added) {
      const prev = node.prev && index.ids.has(node.prev) && this.nodes.get(node.prev);
      if (prev && !prev.next.includes(node.id)) prev.next.push(node.id);
      if (!node.branchId && !parents.has(node.id)) index.last = node;
    }
  }

  getNode(id: ThoughtNodeId): ThoughtNode | null {
    return this.nodes.get(id) ?? null;
  }

  getSessionNodes(sessionId: string): ThoughtNode[] {
    return Array.from(this.sessionIndex.get(sessionId)?.ids ?? [], id => this.nodes.get(id)!)
      .sort((a, b) => a.data.thoughtNumber - b.data.thoughtNumber
        || (a.branchId ?? '').localeCompare(b.branchId ?? ''));
  }

  getMainChainNodes(sessionId: string): ThoughtNode[] {
    return this.getSessionNodes(sessionId).filter(node => !node.branchId);
  }

  getAppendPosition(session: Session) {
    const index = this.sessionIndex.get(session.id);
    return {
      lastThoughtNumber: index?.last?.data.thoughtNumber ?? 0,
      nextThoughtNumber: (index?.highestNumber ?? 0) + 1,
      thoughtCount: session.thoughtCount,
    };
  }

  getThoughtByNumber(sessionId: string, thoughtNumber: number): ThoughtNode | null {
    if (!Number.isSafeInteger(thoughtNumber)) return null;
    const id = `${sessionId}:${thoughtNumber}`;
    return this.sessionIndex.get(sessionId)?.ids.has(id) ? this.getNode(id) : null;
  }

  getRevisionsOf(nodeId: ThoughtNodeId): ThoughtNode[] {
    return Array.from(this.revisedByIndex.get(nodeId) ?? [], id => this.nodes.get(id)!);
  }

  getRevisionHistory(sessionId: string, thoughtNumber: number): ThoughtNode[] {
    const original = this.getThoughtByNumber(sessionId, thoughtNumber);
    if (!original) throw new Error(`Thought ${thoughtNumber} not found in session ${sessionId}`);
    return [original, ...this.getRevisionsOf(original.id)]
      .sort((a, b) => Date.parse(a.data.timestamp) - Date.parse(b.data.timestamp)
        || a.data.thoughtNumber - b.data.thoughtNumber);
  }

  toExportFormat(sessionId: string, session: Session): SessionExport {
    return {
      version: '1.0',
      session,
      ...describeRevisions(this.getSessionNodes(sessionId), id => this.getRevisionsOf(id)),
      exportedAt: new Date().toISOString(),
    };
  }
}

// =============================================================================
// InMemoryStorage Implementation
// =============================================================================

export class InMemoryStorage implements ThoughtboxStorage {
  private config: Config | null = null;
  private sessions: Map<string, Session> = new Map();
  private runs: Map<string, Run> = new Map();
  private auditManifests: Map<string, AuditManifest> = new Map();
  private project: string | null = null;

  /**
   * LinkedThoughtStore is now the SOLE source of truth for thought data.
   * No more double storage - queries go directly to the linked store.
   */
  private linkedStore: LinkedThoughtStore = new LinkedThoughtStore();

  // ===========================================================================
  // Initialization
  // ===========================================================================

  async initialize(): Promise<void> {
    // Initialize config if needed
    if (!this.config) {
      this.config = {
        installId: randomUUID(),
        dataDir: ':memory:',
        disableThoughtLogging: false,
        sessionPartitionGranularity: 'monthly',
        createdAt: new Date(),
      };
    }
  }

  async setProject(project: string): Promise<void> {
    if (this.project === project) return;
    if (this.project !== null) {
      throw new Error(
        `Storage already scoped to project "${this.project}", cannot change to "${project}"`
      );
    }
    this.project = project;
  }

  getProject(): string {
    if (this.project === null) {
      throw new Error('Project scope not established. Set THOUGHTBOX_PROJECT (or pass workspaceId) or connect a client that provides MCP roots.');
    }
    return this.project;
  }

  // ===========================================================================
  // Config Operations
  // ===========================================================================

  async getConfig(): Promise<Config | null> {
    return this.config;
  }

  async updateConfig(attrs: Partial<Config>): Promise<Config> {
    if (!this.config) {
      this.config = {
        installId: attrs.installId || randomUUID(),
        dataDir: attrs.dataDir || ':memory:',
        disableThoughtLogging: attrs.disableThoughtLogging ?? false,
        sessionPartitionGranularity: attrs.sessionPartitionGranularity || 'monthly',
        createdAt: new Date(),
      };
    } else {
      this.config = { ...this.config, ...attrs };
    }
    return this.config;
  }

  /**
   * In-memory backend has no alias configuration source (SPEC-003 D3 defines
   * aliases as a project-local file), so no aliases are ever configured.
   */
  async loadAliases(): Promise<Record<string, string> | undefined> {
    return undefined;
  }

  // ===========================================================================
  // Session Operations
  // ===========================================================================

  async createSession(params: CreateSessionParams): Promise<Session> {
    const id = params.id || randomUUID();
    const now = new Date();

    const session: Session = {
      id,
      title: params.title,
      description: params.description,
      tags: params.tags || [],
      thoughtCount: 0,
      branchCount: 0,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
    };

    this.sessions.set(id, session);
    // No need to initialize linkedStore - nodes are created on demand

    return session;
  }

  async getSession(id: string): Promise<Session | null> {
    return this.sessions.get(id) || null;
  }

  async updateSession(id: string, attrs: Partial<Session>): Promise<Session> {
    const existing = this.sessions.get(id);
    if (!existing) throw new Error(`Session ${id} not found`);

    const updated: Session = { ...existing, ...attrs, updatedAt: new Date() };
    if (attrs.status === 'completed' && !updated.completedAt) {
      updated.completedAt = new Date();
    }
    this.sessions.set(id, updated);
    return updated;
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
    this.auditManifests.delete(id);
    this.linkedStore.clearSession(id);
  }

  async listSessions(filter?: SessionFilter): Promise<Session[]> {
    let sessions = Array.from(this.sessions.values());

    // Apply tag filter
    if (filter?.tags && filter.tags.length > 0) {
      sessions = sessions.filter((session) =>
        filter.tags!.some((tag) => session.tags.includes(tag))
      );
    }

    // Apply search filter
    if (filter?.search) {
      const searchLower = filter.search.toLowerCase();
      sessions = sessions.filter(
        (session) =>
          session.title.toLowerCase().includes(searchLower) ||
          session.description?.toLowerCase().includes(searchLower) ||
          session.tags.some((tag) => tag.toLowerCase().includes(searchLower))
      );
    }

    // Apply sorting
    const sortBy = filter?.sortBy || 'updatedAt';
    const sortOrder = filter?.sortOrder || 'desc';
    
    sessions.sort((a, b) => {
      let aVal: string | Date;
      let bVal: string | Date;
      
      if (sortBy === 'title') {
        aVal = a.title;
        bVal = b.title;
      } else if (sortBy === 'createdAt') {
        aVal = a.createdAt;
        bVal = b.createdAt;
      } else {
        aVal = a.updatedAt;
        bVal = b.updatedAt;
      }
      
      if (sortOrder === 'desc') {
        return aVal > bVal ? -1 : aVal < bVal ? 1 : 0;
      } else {
        return aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
      }
    });

    // Apply limit and offset
    if (filter?.offset) {
      sessions = sessions.slice(filter.offset);
    }
    if (filter?.limit) {
      sessions = sessions.slice(0, filter.limit);
    }

    return sessions;
  }

  async createRun(params: CreateRunParams): Promise<Run> {
    const run: Run = {
      id: params.id || randomUUID(),
      sessionId: params.sessionId,
      otelSessionId: params.otelSessionId,
      startedAt: params.startedAt || new Date(),
    };
    this.runs.set(run.id, run);
    return run;
  }

  async listRunsForSession(sessionId: string): Promise<Run[]> {
    return Array.from(this.runs.values())
      .filter((run) => run.sessionId === sessionId)
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }

  async bindRunOtelSession(
    sessionId: string,
    otelSessionId: string,
    attrs?: { endedAt?: Date },
  ): Promise<Run | null> {
    const candidates = Array.from(this.runs.values())
      .filter((run) => run.sessionId === sessionId && (!run.otelSessionId || run.otelSessionId === otelSessionId))
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

    const run = candidates[0];
    if (!run) return null;

    run.otelSessionId = otelSessionId;
    if (attrs?.endedAt) run.endedAt = attrs.endedAt;
    this.runs.set(run.id, run);
    return run;
  }

  async endRunsForSession(sessionId: string, endedAt = new Date()): Promise<void> {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && !run.endedAt) {
        run.endedAt = endedAt;
        this.runs.set(run.id, run);
      }
    }
  }

  // ===========================================================================
  // Thought Operations
  // ===========================================================================

  async getAppendPosition(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    return this.linkedStore.getAppendPosition(session);
  }

  async saveThought(sessionId: string, thought: NewThought): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    this.linkedStore.addNode(sessionId, {
      ...thought,
      timestamp: thought.timestamp || new Date().toISOString(),
    });
    session.thoughtCount++;
    session.updatedAt = new Date();
  }

  async getThoughts(sessionId: string): Promise<ThoughtData[]> {
    // Get main chain nodes from linked store
    const nodes = this.linkedStore.getMainChainNodes(sessionId);
    return nodes.map(node => node.data);
  }

  async getAllThoughts(sessionId: string): Promise<ThoughtData[]> {
    // Get all nodes (main chain + branches) from linked store
    const nodes = this.linkedStore.getSessionNodes(sessionId);
    return nodes.map(node => node.data);
  }

  async getThought(
    sessionId: string,
    thoughtNumber: number
  ): Promise<ThoughtData | null> {
    const node = this.linkedStore.getThoughtByNumber(sessionId, thoughtNumber);
    return node ? node.data : null;
  }

  async getRevisionHistory(sessionId: string, thoughtNumber: number): Promise<ThoughtNode[]> {
    if (!this.sessions.has(sessionId)) throw new Error(`Session ${sessionId} not found`);
    return this.linkedStore.getRevisionHistory(sessionId, thoughtNumber);
  }

  // ===========================================================================
  // Export Operations
  // ===========================================================================

  async exportSession(
    sessionId: string,
    format: 'json' | 'markdown'
  ): Promise<string> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    return formatSession(session, await this.getAllThoughts(sessionId), format);
  }

  /**
   * Export session as linked node structure (for filesystem export)
   */
  async toLinkedExport(sessionId: string): Promise<SessionExport> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const exportData = this.linkedStore.toExportFormat(sessionId, session);
    const auditManifest = this.auditManifests.get(sessionId);
    if (auditManifest) exportData.auditManifest = auditManifest;
    return exportData;
  }

  // ===========================================================================
  // Audit Manifest Operations (AUDIT-003)
  // ===========================================================================

  async saveAuditManifest(sessionId: string, manifest: AuditManifest): Promise<void> {
    if (!this.sessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} not found`);
    }
    this.auditManifests.set(sessionId, manifest);
  }

  async getAuditManifest(sessionId: string): Promise<AuditManifest | null> {
    if (!this.sessions.has(sessionId)) return null;
    return this.auditManifests.get(sessionId) ?? null;
  }

  // ===========================================================================
  // Integrity Operations
  // ===========================================================================

  async validateSessionIntegrity(sessionId: string): Promise<IntegrityValidationResult> {
    const session = this.sessions.get(sessionId);
    
    // In-memory storage is always consistent
    return {
      valid: !!session,
      sessionExists: !!session,
      manifestExists: !!session, // No manifest in memory mode
      manifestValid: !!session,
      missingThoughtFiles: [],
      missingBranchFiles: {},
      errors: session ? [] : [`Session ${sessionId} not found`],
    };
  }
}
