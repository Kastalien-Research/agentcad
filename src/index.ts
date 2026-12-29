#!/usr/bin/env node

/**
 * Unicomplex MCP Server - Entry Point (Streamable HTTP, local-only)
 */

import crypto from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import type { Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "./server-factory.js";
import { LOCAL_WORKSPACE_ID } from "./constants.js";
import {
  FileSystemStorage,
  InMemoryStorage,
  type ThoughtboxStorage,
} from "./persistence/index.js";
import { createFileSystemHubStorage } from "./hub/hub-storage-fs.js";
import type { HubStorage } from "./hub/hub-types.js";
import { createHubHandler, type HubEvent } from "./hub/hub-handler.js";
import {
  createThoughtStoreAdapter,
  type ThoughtStoreAdapter,
} from "./hub/thought-store-adapter.js";
import { createHubApiSurface, shouldWarnOnExposedLocalMode } from "./http/hub-http.js";
import { coordinationHealth, createCelldClient } from "./celld/client.js";
import { createBackendRegistry } from "./celld/backend-registry.js";
import { createRoutedHubHandler } from "./celld/routed-handler.js";
import { forCodeMode } from "./celld/result-page.js";
import { createHubReadModel } from "./celld/read-model.js";
import { createEventStreamSurface } from "./http/event-stream.js";
import { createModernMcp } from "./http/modern-mcp.js";
import type { EventBackend } from "./http/impact-events.js";
import { DASHBOARD_HTML } from "./http/dashboard.js";
import { thoughtEmitter } from "./events/thought-emitter.js";

const SERVER_VERSION = "0.1.0";

/**
 * Get the storage backend based on environment configuration.
 *
 * THOUGHTBOX_STORAGE=memory -> InMemoryStorage (volatile, for testing)
 * THOUGHTBOX_STORAGE=fs     -> FileSystemStorage (persistent, default)
 *
 * HUB_DATA_DIR -> data directory for sessions, hub state, and tasks
 *                 (default: ~/.team-hub)
 *
 * Project scope is set from LOCAL_WORKSPACE_ID (or THOUGHTBOX_PROJECT).
 */
interface StorageFactory {
  getStorage: () => ThoughtboxStorage;
}

interface StorageBundle {
  factory: StorageFactory;
  hubStorage: HubStorage;
  dataDir: string;
}

async function createStorage(): Promise<StorageBundle> {
  const storageType = (process.env.THOUGHTBOX_STORAGE || "fs").toLowerCase();

  // Base directory for session storage, hub state, and the MCP task store.
  const baseDir =
    process.env.HUB_DATA_DIR || path.join(os.homedir(), ".team-hub");

  // An unpinned HUB_DATA_DIR is exactly how a durable agent/workspace
  // identity can fork or vanish across sessions or environments (observed
  // 2026-08-02): whichever default resolves differs by machine/user/shell,
  // so silently falling back here is the failure, not just a config gap.
  // This line is deliberately loud (unconditional, not debug-gated) so the
  // resolved path is visible in every server log, not just the failure mode.
  if (!process.env.HUB_DATA_DIR) {
    console.error(
      `[Storage] HUB_DATA_DIR is unset — falling back to default data dir: ${baseDir}. ` +
        `Set HUB_DATA_DIR explicitly to pin durable identity across sessions/environments.`,
    );
  }

  if (storageType === "memory") {
    // Session/thought storage is volatile; hub state still goes through the
    // filesystem hub storage under baseDir — there is no in-memory HubStorage
    // implementation, and this is what the upstream local branch did.
    console.error("[Storage] Using in-memory session storage (volatile)");
    return {
      factory: { getStorage: () => new InMemoryStorage() },
      hubStorage: createFileSystemHubStorage(baseDir),
      dataDir: baseDir,
    };
  }

  console.error(`[Storage] Using filesystem storage at ${baseDir}`);

  // Base init for FileSystem: config, legacy migration. Done once globally.
  const fsStorage = new FileSystemStorage({
    basePath: baseDir,
    partitionGranularity: "monthly",
  });
  await fsStorage.initialize();

  return {
    factory: {
      getStorage: () =>
        new FileSystemStorage({
          basePath: baseDir,
          partitionGranularity: "monthly",
        }),
    },
    hubStorage: createFileSystemHubStorage(baseDir),
    dataDir: baseDir,
  };
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: Awaited<ReturnType<typeof createMcpServer>>;
  workspaceId: string;
}

async function startHttpServer() {
  const { factory, hubStorage, dataDir } = await createStorage();

  // Hub thought store: ONE storage instance shared by /hub/api and every MCP
  // session's tb.hub dispatcher. Per-session FileSystemStorage instances each
  // hold an in-memory session index, so a hub main-session created through one
  // instance is invisible to the others — merge_proposal from a second MCP
  // session would fail with "Session not found".
  const hubSessionStorage = factory.getStorage();
  await hubSessionStorage.initialize();
  await hubSessionStorage.setProject(LOCAL_WORKSPACE_ID);
  const localHubThoughtStore: ThoughtStoreAdapter =
    createThoughtStoreAdapter(hubSessionStorage);

  const host = process.env.HOST || "0.0.0.0";
  const app = createMcpExpressApp({ host });

  const port = parseInt(process.env.PORT || "1731", 10);
  const sessions = new Map<string, SessionEntry>();

  if (shouldWarnOnExposedLocalMode(host, false)) {
    console.warn(
      "[Security] Local mode is bound to 0.0.0.0. Hub HTTP endpoints and local storage are not workspace-isolated; do not expose this server to untrusted users.",
    );
  }

  // Unified event stream — currently carries Hub events via SSE.
  const eventStream = createEventStreamSurface();
  const broadcastHubEvent = (event: HubEvent) => {
    eventStream.broadcast({
      source: 'hub',
      type: event.type,
      workspaceId: event.workspaceId,
      timestamp: new Date().toISOString(),
      data: event.data,
    });
  };

  // Bridge the in-process ThoughtEmitter onto the same SSE stream under the
  // 'thought' source. All three emitter shapes collapse to one event type; the
  // variant travels in `data.kind`. Thought events belong to the local
  // workspace — the emitter is process-wide and carries no workspace of its own.
  const bridgeThought = (kind: 'added' | 'revised' | 'branched') =>
    (payload: { sessionId: string; thought: { thoughtNumber: number; thoughtType?: string } }) => {
      eventStream.broadcast({
        source: 'thought',
        type: 'thought_recorded',
        workspaceId: LOCAL_WORKSPACE_ID,
        timestamp: new Date().toISOString(),
        data: {
          sessionId: payload.sessionId,
          thoughtNumber: payload.thought.thoughtNumber,
          thoughtType: payload.thought.thoughtType,
          kind,
        },
      });
    };

  thoughtEmitter.on('thought:added', bridgeThought('added'));
  thoughtEmitter.on('thought:revised', bridgeThought('revised'));
  thoughtEmitter.on('thought:branched', bridgeThought('branched'));

  // Celld composition (RFC 0001): ONE process-shared filesystem handler.
  // When HUB_CELLD_ENDPOINTS is configured, wrap it in the routed handler so
  // every MCP session and /hub/api share one routing view; filesystem
  // workspaces flow through unchanged and an active celld route never falls
  // back. The registry file lives beside the hub data it routes.
  const filesystemHubHandler = createHubHandler(
    hubStorage,
    localHubThoughtStore,
    broadcastHubEvent,
  );
  const celldEndpoints = (process.env.HUB_CELLD_ENDPOINTS ?? "")
    .split(",")
    .map((endpoint) => endpoint.trim())
    .filter((endpoint) => endpoint.length > 0);
  if ((process.env.HUB_CELLD_REQUIRED ?? "").toLowerCase() === "true" && celldEndpoints.length === 0) {
    throw new Error(
      "HUB_CELLD_REQUIRED=true but HUB_CELLD_ENDPOINTS is empty — refusing to start without a celld route",
    );
  }
  let sharedHubHandler = filesystemHubHandler;
  let hubReadModel = createHubReadModel({ hubStorage });
  let eventBackend: EventBackend | undefined;
  if (celldEndpoints.length > 0) {
    const celldTransport = createCelldClient({
      endpoints: celldEndpoints,
      timeoutMs: parseInt(process.env.HUB_CELLD_REQUEST_TIMEOUT_MS || "10000", 10),
    });
    const backendRegistry = createBackendRegistry(dataDir);
    eventBackend = { registry: backendRegistry, transport: celldTransport };
    sharedHubHandler = createRoutedHubHandler({
      inner: filesystemHubHandler,
      transport: celldTransport,
      registry: backendRegistry,
      onEvent: broadcastHubEvent,
    });
    hubReadModel = createHubReadModel({
      hubStorage,
      registry: backendRegistry,
      transport: celldTransport,
    });
    console.error(`[celld] Workspace routing enabled via ${celldEndpoints.join(", ")}`);
  }

  const codeModeHubHandler = forCodeMode(sharedHubHandler);
  const toolArgs = () => ({
    storage: factory.getStorage(),
    hubStorage,
    hubThoughtStore: localHubThoughtStore,
    hubHandler: codeModeHubHandler,
    dataDir,
    workspaceId: LOCAL_WORKSPACE_ID,
    onHubEvent: broadcastHubEvent,
    config: { disableThoughtLogging: (process.env.DISABLE_THOUGHT_LOGGING || "").toLowerCase() === "true" },
  });
  const modern = createModernMcp(toolArgs, eventBackend);
  // fast-agent 0.10.80 appends /mcp to an HTTP base URL without a query.
  // Both spellings reach the same modern endpoint and shared Hub.
  app.all(["/mcp/modern", "/mcp/modern/mcp"], modern.handle);

  app.all("/mcp", async (req: Request, res: Response) => {
    const mcpSessionId = req.headers["mcp-session-id"] as string | undefined;

    console.error(`[MCP] ${req.method} request, session: ${mcpSessionId || 'new'}`);

    try {
      if (mcpSessionId && sessions.has(mcpSessionId)) {
        const entry = sessions.get(mcpSessionId)!;
        await entry.transport.handleRequest(req, res, req.body);
        if (req.method === "DELETE") {
          sessions.delete(mcpSessionId);
          entry.transport.close();
        }
        return;
      }

      // A restart invalidates the in-memory transport, while the durable Hub
      // agent and command receipts survive. A 404 tells the client to perform
      // a new handshake. Never create a transport under a supplied ID.
      const id = typeof req.body?.id === "string" || typeof req.body?.id === "number" ? req.body.id : null;
      if (mcpSessionId !== undefined) {
        res.status(404).json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } });
        return;
      }
      if (req.method !== "POST" || !isInitializeRequest(req.body)) {
        res.status(400).json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Initialize a session first" } });
        return;
      }
      const sessionId = crypto.randomUUID();

      const server = await createMcpServer({ sessionId, ...toolArgs() });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => sessionId,
        enableJsonResponse: true,
        onsessioninitialized: () => {
          sessions.set(sessionId, { transport, server, workspaceId: LOCAL_WORKSPACE_ID });
        },
      });
      transport.onclose = () => sessions.delete(sessionId);

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);

    } catch (error) {
      console.error("MCP ERROR:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get("/health", (_: Request, res: Response) =>
    res.json({
      status: "ok",
      transport: "streamable-http",
      server: "unicomplex",
      version: SERVER_VERSION,
    })
  );

  app.get("/health/coordination", async (_: Request, res: Response) => {
    const result = await coordinationHealth({ endpoints: celldEndpoints, timeoutMs: 2000 });
    res.status(result.status === "ready" ? 200 : 503).json(result);
  });

  app.get("/info", (_: Request, res: Response) =>
    res.json({
      status: "ok",
      server: { name: "unicomplex", version: SERVER_VERSION },
      workspaceId: LOCAL_WORKSPACE_ID,
      dataDir,
      tools: ["thoughtbox_search", "thoughtbox_execute"],
      endpoints: ["/mcp", "/mcp/modern", "/hub/api", "/events", "/dashboard", "/health", "/health/coordination", "/info"],
    })
  );

  // Live team dashboard — a single self-contained page that consumes /events.
  app.get("/dashboard", (_: Request, res: Response) => {
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(DASHBOARD_HTML);
  });

  // Hub HTTP surface (`POST /hub/api`) for non-MCP clients, plus the SSE
  // event stream (`GET /events`). The handler is the SAME shared (possibly
  // celld-routed) instance the MCP sessions use, and the two read-only GET
  // endpoints go through the read model so celld workspaces are visible.
  createHubApiSurface(sharedHubHandler, hubReadModel).mount(app);
  eventStream.mount(app);

  const httpServer = app.listen(port, host, () => {
    console.log(`Unicomplex MCP Server listening on port ${port}`);
  });

  const shutdown = async () => {
    await modern.close();
    for (const entry of sessions.values()) {
      try {
        entry.transport.close();
      } catch {
        // ignore
      }
    }
    httpServer.close(() => process.exit(0));
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

startHttpServer().catch((error) => {
  console.error("Fatal error starting HTTP server:", error);
  process.exit(1);
});
