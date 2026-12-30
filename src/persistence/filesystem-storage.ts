/**
 * FileSystemStorage Implementation
 *
 * File-based persistence for local-first Thoughtbox.
 * Uses LinkedThoughtStore as in-memory index with immediate write-through to disk.
 *
 * Directory structure:
 *   ~/.thoughtbox/
 *   ├── config.json
 *   └── sessions/
 *       └── {partition}/          # e.g., 2026-01 for monthly
 *           └── {session-uuid}/
 *               ├── manifest.json
 *               ├── 001.json      # ThoughtNode files
 *               ├── 002.json
 *               └── branches/   (read-only v1 archives)
 *                   └── {branch-id}/
 *                       ├── 001.json
 *                       └── 002.json
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { formatSession } from './session-archive.js';
import { LinkedThoughtStore } from './storage.js';
import type {
  ThoughtboxStorage,
  Config,
  Session,
  Run,
  CreateSessionParams,
  CreateRunParams,
  SessionFilter,
  ThoughtData,
  NewThought,
  IntegrityValidationResult,
  ThoughtNode,
  SessionExport,
  SessionManifest,
  TimePartitionGranularity,
  AuditManifest,
} from './types.js';

// =============================================================================
// Types
// =============================================================================

export interface FileSystemStorageOptions {
  /** Base directory for all data. Default: ~/.thoughtbox */
  basePath?: string;
  /** Time partition granularity. Default: 'monthly' */
  partitionGranularity?: TimePartitionGranularity;
}

export class StorageNotScopedError extends Error {
  constructor() {
    super('Project scope not established. Set THOUGHTBOX_PROJECT (or pass workspaceId) or connect a client that provides MCP roots.');
    this.name = 'StorageNotScopedError';
  }
}

// =============================================================================
// FileSystemStorage Implementation
// =============================================================================

// One Hub process hosts multiple MCP connections, each with its own
// FileSystemStorage. Serialize the complete read-modify-write per manifest
// across those instances, including run and session updates.
const manifestWrites = new Map<string, Promise<unknown>>();

export class FileSystemStorage implements ThoughtboxStorage {
  private basePath: string;
  private partitionGranularity: TimePartitionGranularity;
  private project: string | null = null;
  private config: Config | null = null;
  private sessions: Map<string, Session> = new Map();
  private observedManifest = new WeakMap<Session, string>();
  private runs: Map<string, Run> = new Map();
  private linkedStore: LinkedThoughtStore = new LinkedThoughtStore();
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(options: FileSystemStorageOptions = {}) {
    this.basePath = options.basePath || path.join(os.homedir(), '.thoughtbox');
    this.partitionGranularity = options.partitionGranularity || 'monthly';
  }

  // ===========================================================================
  // Project Scoping
  // ===========================================================================

  async setProject(project: string): Promise<void> {
    await this.initialize();
    if (this.project === project) return;
    if (this.project !== null) {
      throw new Error(
        `Storage already scoped to project "${this.project}", cannot change to "${project}"`
      );
    }
    this.project = project;

    // Create project directory structure
    await fs.mkdir(this.getProjectDir(), { recursive: true });
    await fs.mkdir(this.getSessionsDir(), { recursive: true });

    // Load existing sessions for this project
    await this.loadAllSessions();
  }

  getProject(): string {
    if (this.project === null) throw new StorageNotScopedError();
    return this.project;
  }

  private ensureScoped(): void {
    if (this.project === null) throw new StorageNotScopedError();
  }

  // ===========================================================================
  // Path Helpers
  // ===========================================================================

  private getConfigPath(): string {
    return path.join(this.basePath, 'config.json');
  }

  private getProjectDir(): string {
    if (this.project === null) throw new StorageNotScopedError();
    return path.join(this.basePath, 'projects', this.project);
  }

  private getSessionsDir(): string {
    return path.join(this.getProjectDir(), 'sessions');
  }

  private getAliasesPath(): string {
    return path.join(this.getProjectDir(), 'aliases.json');
  }

  private generatePartitionPath(): string {
    const now = new Date();
    switch (this.partitionGranularity) {
      case 'monthly':
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      case 'weekly': {
        const weekNum = this.getWeekNumber(now);
        return `${now.getFullYear()}-W${String(weekNum).padStart(2, '0')}`;
      }
      case 'daily':
        return now.toISOString().split('T')[0];
      case 'none':
      default:
        return '';
    }
  }

  private getWeekNumber(date: Date): number {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  }

  private getSessionDir(sessionId: string, partitionPath?: string): string {
    if (partitionPath) {
      return path.join(this.getSessionsDir(), partitionPath, sessionId);
    }
    return path.join(this.getSessionsDir(), sessionId);
  }

  private getManifestPath(sessionDir: string): string {
    return path.join(sessionDir, 'manifest.json');
  }

  private getAuditManifestPath(sessionDir: string): string {
    return path.join(sessionDir, 'audit-manifest.json');
  }

  private getThoughtPath(sessionDir: string, thoughtNumber: number): string {
    return path.join(sessionDir, `${String(thoughtNumber).padStart(3, '0')}.json`);
  }

  // ===========================================================================
  // Atomic Write Helper
  // ===========================================================================

  private async withManifest<T>(
    session: Session,
    change: (manifest: SessionManifest, file: string) => Promise<T>,
  ): Promise<T> {
    const file = path.resolve(this.getManifestPath(this.getSessionDir(session.id, session.partitionPath)));
    const update = async () => change(JSON.parse(await fs.readFile(file, 'utf8')), file);
    const previous = manifestWrites.get(file) ?? Promise.resolve();
    const pending = previous.then(update, update);
    manifestWrites.set(file, pending);
    try {
      return await pending;
    } finally {
      if (manifestWrites.get(file) === pending) manifestWrites.delete(file);
    }
  }

  private async atomicWriteJson(filePath: string, data: unknown): Promise<void> {
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    const content = JSON.stringify(data, null, 2);
    await fs.writeFile(tmpPath, content, 'utf-8');
    await fs.rename(tmpPath, filePath); // Atomic on POSIX
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    // Create base directories
    await fs.mkdir(this.basePath, { recursive: true });

    // Migrate legacy sessions to projects/_default/ if needed
    await this.migrateLegacySessions();

    // Project-specific dirs and session loading happen in setProject()

    // Load or create config
    try {
      const configData = await fs.readFile(this.getConfigPath(), 'utf-8');
      this.config = JSON.parse(configData);
      // Convert date string back to Date object
      if (this.config && typeof this.config.createdAt === 'string') {
        this.config.createdAt = new Date(this.config.createdAt);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Create default config
        this.config = {
          installId: randomUUID(),
          dataDir: this.basePath,
          disableThoughtLogging: false,
          sessionPartitionGranularity: this.partitionGranularity,
          createdAt: new Date(),
        };
        await this.atomicWriteJson(this.getConfigPath(), this.config);
      } else {
        throw error;
      }
    }

    // Session loading happens in setProject()

    this.initialized = true;
  }

  /**
   * Migrate legacy sessions from flat structure to project-isolated structure.
   * Moves ~/.thoughtbox/sessions/ to ~/.thoughtbox/projects/_default/sessions/
   */
  private async migrateLegacySessions(): Promise<void> {
    const defaultProjectDir = path.join(this.basePath, 'projects', '_default');
    const newDefaultSessionsDir = path.join(defaultProjectDir, 'sessions');

    try {
      await fs.mkdir(newDefaultSessionsDir, { recursive: true });

      // 1. Migrate flat legacy sessions folder if it exists
      const legacySessionsDir = path.join(this.basePath, 'sessions');
      try {
        await fs.access(legacySessionsDir);
        // Move its contents into newDefaultSessionsDir instead of renaming, to avoid cross-device link issues or overwrites
        const subEntries = await fs.readdir(legacySessionsDir, { withFileTypes: true });
        for (const sub of subEntries) {
          const dest = path.join(newDefaultSessionsDir, sub.name);
          try {
            await fs.access(dest);
            console.warn(`[Thoughtbox] Skipping ${sub.name}: already exists at destination`);
          } catch {
            await fs.rename(path.join(legacySessionsDir, sub.name), dest);
          }
        }
        await fs.rmdir(legacySessionsDir);
        console.log('[Thoughtbox] Migrated legacy sessions/ directory to projects/_default/sessions/');
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error('[Thoughtbox] Warning: Failed to migrate legacy sessions directory:', e);
        }
      }

      // 2. Migrate top-level date-partition directories (e.g., 2026-01, 2025-12)
      try {
        const entries = await fs.readdir(this.basePath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          
          // Match standard date partition formats: YYYY-MM, YYYY-WXX, YYYY-MM-DD
          if (/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$|^\d{4}-W\d{2}$/.test(entry.name)) {
            const oldPath = path.join(this.basePath, entry.name);
            const newPath = path.join(newDefaultSessionsDir, entry.name);
            
            let targetExists = false;
            try {
              await fs.access(newPath);
              targetExists = true;
            } catch {}

            if (targetExists) {
              const subEntries = await fs.readdir(oldPath, { withFileTypes: true });
              for (const sub of subEntries) {
                await fs.rename(
                  path.join(oldPath, sub.name),
                  path.join(newPath, sub.name),
                );
              }
              await fs.rmdir(oldPath);
            } else {
              await fs.rename(oldPath, newPath);
            }
            console.log(`[Thoughtbox] Migrated legacy partition ${entry.name} to projects/_default/sessions/`);
          }
        }
      } catch (e: unknown) {
         console.error('[Thoughtbox] Warning: Failed to scan for legacy partitions:', e);
      }

    } catch (error: unknown) {
      console.error('[Thoughtbox] Warning: Failed to migrate legacy system:', error);
    }
  }

  private async loadAllSessions(): Promise<void> {
    const sessionsDir = this.getSessionsDir();

    try {
      const entries = await fs.readdir(sessionsDir, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        // Check if this is a partition directory or a session directory
        const entryPath = path.join(sessionsDir, entry.name);

        // Try to load as session first
        const manifestPath = path.join(entryPath, 'manifest.json');
        try {
          await fs.access(manifestPath);
          // It's a session directory (no partition)
          await this.loadSession(entry.name, '');
          continue;
        } catch {
          // Not a session directory, might be a partition
        }

        // Check if it's a partition directory (contains session subdirectories)
        const subEntries = await fs.readdir(entryPath, { withFileTypes: true });
        for (const subEntry of subEntries) {
          if (!subEntry.isDirectory()) continue;

          const subManifestPath = path.join(entryPath, subEntry.name, 'manifest.json');
          try {
            await fs.access(subManifestPath);
            // It's a session directory within a partition
            await this.loadSession(subEntry.name, entry.name);
          } catch {
            // Not a session directory
          }
        }
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      // Sessions directory doesn't exist yet - that's fine
    }
  }

  private async loadSession(sessionId: string, partitionPath: string): Promise<void> {
    const sessionDir = this.getSessionDir(sessionId, partitionPath || undefined);
    const manifestPath = this.getManifestPath(sessionDir);

    try {
      const manifestData = await fs.readFile(manifestPath, 'utf-8');
      const manifest: SessionManifest = JSON.parse(manifestData);

      // Create session from manifest
      const session: Session = {
        id: manifest.id,
        title: manifest.metadata.title,
        description: manifest.metadata.description,
        tags: manifest.metadata.tags,
        thoughtCount: manifest.thoughtFiles.length,
        branchCount: Object.keys(manifest.branchFiles).length,
        status: 'active',
        partitionPath: partitionPath || undefined,
        createdAt: new Date(manifest.metadata.createdAt),
        updatedAt: new Date(manifest.metadata.updatedAt),
        lastAccessedAt: new Date(),
      };

      this.sessions.set(sessionId, session);
      for (const run of manifest.runs || []) {
        this.runs.set(run.id, {
          id: run.id,
          sessionId: run.sessionId,
          otelSessionId: run.otelSessionId,
          startedAt: new Date(run.startedAt),
          endedAt: run.endedAt ? new Date(run.endedAt) : undefined,
        });
      }

      const nodes: ThoughtNode[] = [];
      // Load main chain thoughts
      for (const thoughtFile of manifest.thoughtFiles) {
        const thoughtPath = path.join(sessionDir, thoughtFile);
        try {
          const nodeData = await fs.readFile(thoughtPath, 'utf-8');
          const node: ThoughtNode = JSON.parse(nodeData);
          nodes.push(node);
        } catch (error) {
          console.error(`Failed to load thought file ${thoughtPath}:`, error);
        }
      }

      // Load branch thoughts
      for (const [branchId, branchFiles] of Object.entries(manifest.branchFiles)) {
        for (const thoughtFile of branchFiles) {
          const thoughtPath = path.join(sessionDir, 'branches', branchId, thoughtFile);
          try {
            const nodeData = await fs.readFile(thoughtPath, 'utf-8');
            const node: ThoughtNode = JSON.parse(nodeData);
            nodes.push(node);
          } catch (error) {
            console.error(`Failed to load branch thought file ${thoughtPath}:`, error);
          }
        }
      }
      this.linkedStore.loadNodes(sessionId, nodes);
    } catch (error) {
      console.error(`Failed to load session ${sessionId}:`, error);
    }
  }

  // ===========================================================================
  // Config Operations
  // ===========================================================================

  async getConfig(): Promise<Config | null> {
    await this.initialize();
    return this.config;
  }

  async updateConfig(attrs: Partial<Config>): Promise<Config> {
    await this.initialize();
    if (!this.config) {
      this.config = {
        installId: attrs.installId || randomUUID(),
        dataDir: attrs.dataDir || this.basePath,
        disableThoughtLogging: attrs.disableThoughtLogging ?? false,
        sessionPartitionGranularity: attrs.sessionPartitionGranularity || this.partitionGranularity,
        createdAt: new Date(),
      };
    } else {
      this.config = { ...this.config, ...attrs };
    }

    await this.atomicWriteJson(this.getConfigPath(), this.config);
    return this.config;
  }

  /**
   * Load project-level aliases from <projectDir>/aliases.json (SPEC-003 D3).
   * Returns undefined when no aliases file exists. Throws when the file
   * exists but is not a flat JSON object of string → string entries.
   */
  async loadAliases(): Promise<Record<string, string> | undefined> {
    this.ensureScoped();
    const aliasesPath = this.getAliasesPath();

    let raw: string;
    try {
      raw = await fs.readFile(aliasesPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Malformed aliases file at ${aliasesPath}: ${(error as Error).message}. ` +
          `Expected a JSON object mapping alias keywords to session IDs.`
      );
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        `Invalid aliases file at ${aliasesPath}: expected a JSON object ` +
          `mapping alias keywords to session IDs.`
      );
    }

    const aliases: Record<string, string> = {};
    for (const [keyword, sessionId] of Object.entries(parsed)) {
      if (typeof sessionId !== 'string') {
        throw new Error(
          `Invalid aliases file at ${aliasesPath}: alias "${keyword}" maps to ` +
            `a ${typeof sessionId}, expected a session ID string.`
        );
      }
      aliases[keyword] = sessionId;
    }

    return aliases;
  }

  // ===========================================================================
  // Session Operations
  // ===========================================================================

  async createSession(params: CreateSessionParams): Promise<Session> {
    this.ensureScoped();
    const id = params.id || randomUUID();
    const now = new Date();
    const partitionPath = this.generatePartitionPath();

    const session: Session = {
      id,
      title: params.title,
      description: params.description,
      tags: params.tags || [],
      thoughtCount: 0,
      branchCount: 0,
      status: 'active',
      partitionPath: partitionPath || undefined,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
    };

    // Create session directory
    const sessionDir = this.getSessionDir(id, partitionPath || undefined);
    await fs.mkdir(sessionDir, { recursive: true });

    // Create manifest
    const manifest: SessionManifest = {
      id,
      version: '1.0.0',
      thoughtFiles: [],
      branchFiles: {},
      runs: [],
      metadata: {
        title: params.title,
        description: params.description,
        tags: params.tags || [],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    };

    await this.atomicWriteJson(this.getManifestPath(sessionDir), manifest);

    // Update in-memory state
    this.sessions.set(id, session);

    return session;
  }

  async getSession(id: string): Promise<Session | null> {
    const session = this.sessions.get(id);
    if (!session) return null;
    await this.refreshHistory(session);
    return session;
  }

  async updateSession(id: string, attrs: Partial<Session>): Promise<Session> {
    const existing = this.sessions.get(id);
    if (!existing) throw new Error(`Session ${id} not found`);

    return this.withManifest(existing, async (manifest, file) => {
      const updatedAt = new Date();
      // A reader touching lastAccessedAt must not undo another client's edits.
      if (attrs.title !== undefined) manifest.metadata.title = attrs.title;
      if ('description' in attrs) manifest.metadata.description = attrs.description;
      if (attrs.tags !== undefined) manifest.metadata.tags = attrs.tags;
      manifest.metadata.updatedAt = updatedAt.toISOString();
      await this.atomicWriteJson(file, manifest);
      return Object.assign(existing, attrs, { updatedAt });
    });
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;

    // Delete session directory
    const sessionDir = this.getSessionDir(id, session.partitionPath);
    try {
      await fs.rm(sessionDir, { recursive: true, force: true });
    } catch (error) {
      console.error(`Failed to delete session directory ${sessionDir}:`, error);
    }

    // Update in-memory state
    this.sessions.delete(id);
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
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error(`Session ${params.sessionId} not found`);

    const run: Run = {
      id: params.id || randomUUID(),
      sessionId: params.sessionId,
      otelSessionId: params.otelSessionId,
      startedAt: params.startedAt || new Date(),
    };
    await this.persistRun(run);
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
    const run = Array.from(this.runs.values())
      .filter((candidate) => candidate.sessionId === sessionId && (!candidate.otelSessionId || candidate.otelSessionId === otelSessionId))
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];

    if (!run) return null;
    run.otelSessionId = otelSessionId;
    if (attrs?.endedAt) run.endedAt = attrs.endedAt;
    this.runs.set(run.id, run);
    await this.persistRun(run);
    return run;
  }

  async endRunsForSession(sessionId: string, endedAt = new Date()): Promise<void> {
    const runs = await this.listRunsForSession(sessionId);
    await Promise.all(runs.filter((run) => !run.endedAt).map(async (run) => {
      run.endedAt = endedAt;
      this.runs.set(run.id, run);
      await this.persistRun(run);
    }));
  }

  private async persistRun(run: Run): Promise<void> {
    const session = this.sessions.get(run.sessionId);
    if (!session) return;

    await this.withManifest(session, async (manifest, file) => {
      const runs = manifest.runs ??= [];
      const index = runs.findIndex(candidate => candidate.id === run.id);
      const serialized = {
        id: run.id,
        sessionId: run.sessionId,
        otelSessionId: run.otelSessionId,
        startedAt: run.startedAt.toISOString(),
        endedAt: run.endedAt?.toISOString(),
      };
      if (index >= 0) runs[index] = serialized;
      else runs.push(serialized);
      await this.atomicWriteJson(file, manifest);
    });
  }

  // ===========================================================================
  // Thought Operations
  // ===========================================================================

  /**
   * A client and the Hub can have separate indexes over one directory.
   * Check for a replaced manifest before a read or append. An unchanged
   * history costs one stat, independent of the number of thoughts.
   */
  private async refreshHistory(session: Session): Promise<void> {
    const dir = this.getSessionDir(session.id, session.partitionPath);
    const manifestPath = this.getManifestPath(dir);
    const { ino, size, mtimeNs } = await fs.stat(manifestPath, { bigint: true });
    const version = `${ino}:${size}:${mtimeNs}`;
    if (this.observedManifest.get(session) === version) return;

    const manifest: SessionManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    await this.indexAppends(session, manifest, dir);
    this.observedManifest.set(session, version);
  }

  private async indexAppends(session: Session, manifest: SessionManifest, dir: string): Promise<void> {
    if (manifest.thoughtFiles.length > session.thoughtCount) {
      const nodes: ThoughtNode[] = [];
      for (const file of manifest.thoughtFiles) {
        if (this.linkedStore.getThoughtByNumber(session.id, Number.parseInt(file, 10))) continue;
        const node: ThoughtNode = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
        nodes.push(node);
      }
      this.linkedStore.loadNodes(session.id, nodes);
      session.thoughtCount = manifest.thoughtFiles.length;
      session.updatedAt = new Date(manifest.metadata.updatedAt);
    }
  }

  async getAppendPosition(sessionId: string) {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    return this.linkedStore.getAppendPosition(session);
  }

  async saveThought(sessionId: string, thought: NewThought): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    await this.withManifest(session, async (manifest, manifestPath) => {
      const dir = path.dirname(manifestPath);
      await this.indexAppends(session, manifest, dir);
      const node = this.linkedStore.createNode(sessionId, {
        ...thought,
        timestamp: thought.timestamp || new Date().toISOString(),
      });

      const file = this.getThoughtPath(dir, thought.thoughtNumber);
      await this.publishThought(file, node);
      manifest.thoughtFiles.push(path.basename(file));
      manifest.thoughtFiles.sort();
      manifest.metadata.updatedAt = new Date().toISOString();
      try {
        await this.atomicWriteJson(manifestPath, manifest);
      } catch (error) {
        // This writer exclusively created the file. A failed manifest write
        // must leave the number available for a retry.
        await fs.unlink(file);
        throw error;
      }
      this.linkedStore.loadNodes(sessionId, [node]);
      session.thoughtCount = manifest.thoughtFiles.length;
      session.updatedAt = new Date(manifest.metadata.updatedAt);
    });
  }

  /** Publish a complete file while refusing to replace an existing node. */
  private async publishThought(file: string, node: ThoughtNode): Promise<void> {
    const tmp = file + '.' + randomUUID() + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(node, null, 2), 'utf8');
    try {
      await fs.link(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Thought ${node.id} already exists. Use a new thought number.`);
      }
      throw error;
    } finally {
      await fs.unlink(tmp);
    }
  }

  async getThoughts(sessionId: string): Promise<ThoughtData[]> {
    if (!await this.getSession(sessionId)) return [];
    const nodes = this.linkedStore.getMainChainNodes(sessionId);
    return nodes.map(node => node.data);
  }

  async getAllThoughts(sessionId: string): Promise<ThoughtData[]> {
    if (!await this.getSession(sessionId)) return [];
    const nodes = this.linkedStore.getSessionNodes(sessionId);
    return nodes.map(node => node.data);
  }

  async getThought(sessionId: string, thoughtNumber: number): Promise<ThoughtData | null> {
    if (!await this.getSession(sessionId)) return null;
    const node = this.linkedStore.getThoughtByNumber(sessionId, thoughtNumber);
    return node ? node.data : null;
  }

  async getRevisionHistory(sessionId: string, thoughtNumber: number): Promise<ThoughtNode[]> {
    if (!await this.getSession(sessionId)) throw new Error(`Session ${sessionId} not found`);
    return this.linkedStore.getRevisionHistory(sessionId, thoughtNumber);
  }

  // ===========================================================================
  // Export Operations
  // ===========================================================================

  async exportSession(sessionId: string, format: 'json' | 'markdown'): Promise<string> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    return formatSession(session, await this.getAllThoughts(sessionId), format);
  }

  async toLinkedExport(sessionId: string): Promise<SessionExport> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const exportData = this.linkedStore.toExportFormat(sessionId, session);
    const auditManifest = await this.getAuditManifest(sessionId);
    if (auditManifest) exportData.auditManifest = auditManifest;
    return exportData;
  }

  // ===========================================================================
  // Audit Manifest Operations (AUDIT-003)
  // ===========================================================================

  async saveAuditManifest(sessionId: string, manifest: AuditManifest): Promise<void> {
    this.ensureScoped();
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    const sessionDir = this.getSessionDir(sessionId, session.partitionPath);
    await this.atomicWriteJson(this.getAuditManifestPath(sessionDir), manifest);
  }

  async getAuditManifest(sessionId: string): Promise<AuditManifest | null> {
    this.ensureScoped();
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    const sessionDir = this.getSessionDir(sessionId, session.partitionPath);
    try {
      const data = await fs.readFile(this.getAuditManifestPath(sessionDir), 'utf-8');
      return JSON.parse(data) as AuditManifest;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  // ===========================================================================
  // Integrity Operations
  // ===========================================================================

  async validateSessionIntegrity(sessionId: string): Promise<IntegrityValidationResult> {
    const session = this.sessions.get(sessionId);

    if (!session) {
      return {
        valid: false,
        sessionExists: false,
        manifestExists: false,
        manifestValid: false,
        missingThoughtFiles: [],
        missingBranchFiles: {},
        errors: [`Session ${sessionId} not found`],
      };
    }

    const sessionDir = this.getSessionDir(sessionId, session.partitionPath);
    const manifestPath = this.getManifestPath(sessionDir);
    const errors: string[] = [];
    const missingThoughtFiles: string[] = [];
    const missingBranchFiles: Record<string, string[]> = {};

    // Check manifest exists
    let manifest: SessionManifest | null = null;
    try {
      const manifestData = await fs.readFile(manifestPath, 'utf-8');
      manifest = JSON.parse(manifestData);
    } catch (error) {
      return {
        valid: false,
        sessionExists: true,
        manifestExists: false,
        manifestValid: false,
        missingThoughtFiles: [],
        missingBranchFiles: {},
        errors: [`Manifest not found: ${manifestPath}`],
      };
    }

    // TypeScript doesn't narrow after try-catch, so add explicit check
    if (!manifest) {
      return {
        valid: false,
        sessionExists: true,
        manifestExists: false,
        manifestValid: false,
        missingThoughtFiles: [],
        missingBranchFiles: {},
        errors: ['Manifest parsed as null'],
      };
    }

    // Check thought files
    for (const thoughtFile of manifest.thoughtFiles) {
      const thoughtPath = path.join(sessionDir, thoughtFile);
      try {
        await fs.access(thoughtPath);
      } catch {
        missingThoughtFiles.push(thoughtFile);
        errors.push(`Missing thought file: ${thoughtFile}`);
      }
    }

    // Check branch files
    for (const [branchId, branchFiles] of Object.entries(manifest.branchFiles)) {
      for (const thoughtFile of branchFiles) {
        const thoughtPath = path.join(sessionDir, 'branches', branchId, thoughtFile);
        try {
          await fs.access(thoughtPath);
        } catch {
          if (!missingBranchFiles[branchId]) {
            missingBranchFiles[branchId] = [];
          }
          missingBranchFiles[branchId].push(thoughtFile);
          errors.push(`Missing branch thought file: ${branchId}/${thoughtFile}`);
        }
      }
    }

    return {
      valid: errors.length === 0,
      sessionExists: true,
      manifestExists: true,
      manifestValid: true,
      missingThoughtFiles,
      missingBranchFiles,
      errors,
    };
  }
}
