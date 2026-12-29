// Build first. Each stdio client gets a fresh Code Mode runtime.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../dist/server-factory.js";
import { memoryClient } from "./memory-client.mjs";

const memory = memoryClient(process.argv[2] ?? process.cwd(), process.env.UC_MEMORY_KEY);
const server = await createMcpServer({ memory });
await server.connect(new StdioServerTransport());
