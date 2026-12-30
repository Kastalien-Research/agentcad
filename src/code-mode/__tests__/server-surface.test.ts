import { describe, it, expect, onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSystemHubStorage } from "../../hub/hub-storage-fs.js";
import { createThoughtStoreAdapter } from "../../hub/thought-store-adapter.js";
import { createMcpServer, type CreateMcpServerArgs } from "../../server-factory.js";
import { InMemoryStorage, FileSystemStorage } from "../../persistence/index.js";

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function connectedClient(args: CreateMcpServerArgs = {}) {
  const server = await createMcpServer({
    storage: new InMemoryStorage(),
    logger: silentLogger,
    config: { disableThoughtLogging: true },
    ...args,
  });
  const client = new Client(
    { name: "codemode-test-client", version: "1.0.0" },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { server, client };
}

function textContent(block: unknown): string {
  if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
    return block.text;
  }
  throw new Error("Expected a text response");
}

describe("createMcpServer tool surface", () => {
  it("registers exactly the two Code Mode public tools", async () => {
    const { server, client } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((tool) => tool.name).sort();

      expect(toolNames).toEqual(["thoughtbox_execute", "thoughtbox_search"]);
      expect(client.getInstructions()).toContain("thoughtbox_search");
      expect(client.getInstructions()).toContain("thoughtbox_execute");
      expect(client.getInstructions()).not.toContain("thoughtbox_peer_notebook");
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it("lists and serves the gateway operations catalog resource", async () => {
    const { server, client } = await connectedClient();
    try {
      const { resources } = await client.listResources();
      const listed = resources.find(
        (resource) => resource.uri === "thoughtbox://gateway/operations",
      );
      expect(listed).toBeDefined();

      const { contents } = await client.readResource({
        uri: "thoughtbox://gateway/operations",
      });
      expect(contents).toHaveLength(1);
      expect(contents[0]?.mimeType).toBe("application/json");

      const catalog = JSON.parse(textContent(contents[0])) as {
        version: string;
        publicTools: Array<{ name: string }>;
        operations: Record<
          string,
          Record<
            string,
            {
              title: string;
              description: string;
              inputSchema?: { properties?: Record<string, unknown>; allOf?: unknown[] };
              sdkMethod?: string;
            }
          >
        >;
      };
      expect(catalog.version).toBe("1.0.0");
      expect(catalog.publicTools.map((tool) => tool.name)).toEqual([
        "thoughtbox_search",
        "thoughtbox_execute",
      ]);
      expect(Object.keys(catalog.operations).sort()).toEqual([
        "hub",
        "session",
        "thought",
        "vars",
      ]);
      expect(catalog.operations["thought"]?.["thoughtbox_thought"]?.description).toEqual(
        expect.any(String),
      );

      // KNOWN-ISSUES #3: the served catalog must name the callable for every
      // hub operation, since its own keys are snake_case and tb.hub is not.
      const hub = catalog.operations["hub"]!;
      const hubNames = Object.keys(hub);
      expect(hubNames).toHaveLength(40);
      expect(hubNames.filter((name) => !hub[name]!.sdkMethod)).toEqual([]);
      expect(hub["review_proposal"]?.sdkMethod).toBe("tb.hub.reviewProposal");

      // KNOWN-ISSUES #2: the served thoughtbox_thought schema must document
      // the payloads each thoughtType requires, not just the three base
      // fields. Contract details are pinned in catalog-drift.test.ts.
      const thought = catalog.operations["thought"]!["thoughtbox_thought"]!;
      expect(JSON.stringify(thought)).not.toMatch(/branchFromThought|branchId|branching/i);
      expect(thought.inputSchema?.allOf).toEqual(expect.any(Array));
      expect((thought.inputSchema!.allOf as unknown[]).length).toBe(7);
      for (const payload of [
        "options",
        "actionResult",
        "beliefs",
        "assumptionChange",
        "contextData",
        "progressData",
        "receiptData",
      ]) {
        expect(thought.inputSchema?.properties).toHaveProperty(payload);
        expect(thought.description).toContain(payload);
      }

      const opDetail = await client.readResource({
        uri: "thoughtbox://gateway/operations/thoughtbox_thought",
      });
      const op = JSON.parse(textContent(opDetail.contents[0])) as {
        module: string;
        name: string;
        title: string;
      };
      expect(op.module).toBe("thought");
      expect(op.name).toBe("thoughtbox_thought");

      await expect(
        client.readResource({ uri: "thoughtbox://gateway/operations/no_such_op" }),
      ).rejects.toThrow(/Unknown gateway operation/);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});

async function execute(client: Client, expression: string) {
  const reply = await client.callTool({
    name: "thoughtbox_execute",
    arguments: { code: "async () => " + expression },
  });
  if (!Array.isArray(reply.content)) throw new Error("Missing tool response");
  const text = textContent(reply.content[0]);
  const payload = JSON.parse(text);
  if (reply.isError || payload.error) throw new Error(payload.error ?? text);
  return payload.result;
}

it("rejects either old branch field before a session is created or changed", async () => {
  const { client, server } = await connectedClient();
  onTestFinished(async () => { await Promise.allSettled([client.close(), server.close()]); });
  const write = (extra: object) => execute(client, "tb.thought(" + JSON.stringify({
    thoughtType: "finding", thought: "sample", nextThoughtNeeded: true, ...extra,
  }) + ")");
  for (const old of [{ branchId: "side" }, { branchFromThought: 0 }, { branchFromThought: 1, branchId: "side" }]) {
    await expect(write(old)).rejects.toThrow(/branches are retired/i);
  }
  expect((await execute(client, "tb.session.list()")).count).toBe(0);
  const first = await write({});
  await expect(write({ sessionTitle: "different", branchId: "x" })).rejects.toThrow(/branches are retired/i);
  await expect(write({ revisesThought: "side:1" })).rejects.toThrow(/positive integer/i);
  const second = await write({ isRevision: true, revisesThought: 1, verbose: true });
  expect(second).toMatchObject({ sessionId: first.sessionId, thoughtNumber: 2, thoughtHistoryLength: 2 });
  expect(second).not.toHaveProperty("branches");
  for (const uri of ["thoughtbox://patterns-cookbook", "thoughtbox://guidance/parallel-verification"]) {
    const guide = await client.readResource({ uri });
    expect(textContent(guide.contents[0])).not.toMatch(/branchFromThought|branchId|tb\.branch/);
  }
});

it("preserves a client's finding, coordinator attribution and revision history across a Hub merge and reopen", async () => {
  const basePath = await mkdtemp(join(tmpdir(), "unicomplex-mcp-"));
  const work = new FileSystemStorage({ basePath });
  await work.setProject("fixture");
  const hubStorage = createFileSystemHubStorage(basePath);
  const hubThoughtStore = createThoughtStoreAdapter(work);
  const clients: Awaited<ReturnType<typeof connectedClient>>[] = [];
  onTestFinished(async () => {
    await Promise.allSettled(clients.flatMap(({ client, server }) => [client.close(), server.close()]));
    await rm(basePath, { recursive: true, force: true });
  });
  const open = async () => {
    const pair = await connectedClient({
      storage: new FileSystemStorage({ basePath }), hubStorage, hubThoughtStore, workspaceId: "fixture",
    });
    clients.push(pair);
    return (method: string, args: unknown) => execute(pair.client, "tb." + method + "(" + JSON.stringify(args) + ")");
  };

  const hub = await open();
  const { agentId } = await hub("hub.register", { name: "Coordinator" });
  const { agentId: author } = await hub("hub.register", { name: "Analyst" });
  const { workspaceId, mainSessionId: sessionId } = await hub("hub.createWorkspace", {
    name: "Fixture", description: "Isolated history test", agentId,
  });
  const base = { agentId, workspaceId };
  const worker = { agentId: author, workspaceId };
  await hub("hub.joinWorkspace", worker);
  const { problemId } = await hub("hub.createProblem", { ...base, title: "Review", description: "Compare" });
  const writer = await open();
  await writer("session.resume", { sessionId });
  const finding = { thoughtType: "finding", nextThoughtNeeded: true, agentName: "Analyst", agentId: author };
  await writer("thought", { ...finding, thought: "original" });
  const label = "unicomplex/worker-7";
  const claim = await hub("hub.claimProblem", { ...worker, problemId, branchId: label });
  expect(claim).toMatchObject({ branchId: label, branchFromThought: 0 });
  const { proposalId } = await hub("hub.createProposal", {
    ...worker, problemId, sourceBranch: label, title: "Option A", description: "Matches the evidence",
  });
  await hub("hub.reviewProposal", { ...base, proposalId, verdict: "approve", reasoning: "Checked" });
  const merge = await hub("hub.mergeProposal", { ...base, proposalId, mergeMessage: "approved" });
  expect(merge.mergeThoughtNumber).toBe(2);
  const sameConnection = await writer("session.get", { sessionId });
  expect(sameConnection.session.thoughtCount).toBe(2);
  expect(sameConnection.thoughts[1]).toMatchObject({ thought: "approved", agentId });
  await writer("thought", { ...finding, thought: "correction", isRevision: true, revisesThought: 1 });

  const fresh = await open();
  const { thoughts, branches } = await fresh("session.get", { sessionId });
  expect(branches).toEqual({});
  expect(thoughts).toMatchObject([
    { thoughtNumber: 1, thought: "original", agentId: author, agentName: "Analyst" },
    { thoughtNumber: 2, thought: "approved", agentId, agentName: "Coordinator" },
    { thoughtNumber: 3, thought: "correction", revisesThought: 1 },
  ]);
  const revisions = await fresh("session.queryThoughts", { sessionId, revisionsOf: 1 });
  expect(revisions.thoughts.map((t: { thoughtNumber: number }) => t.thoughtNumber)).toEqual([1, 3]);
});
