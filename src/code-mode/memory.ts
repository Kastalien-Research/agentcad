/** Capability-scoped Code Mode. Construct only for a separately bound local process. */
import type { SearchCatalog } from "./search-index.js";

export interface MemoryPort {
  operations: readonly string[];
  mutations: readonly string[];
  call(method: string, params: Record<string, unknown>, options: {
    audience: "private" | "project";
    requestId?: string;
  }): Promise<unknown>;
}

export interface HandleStore {
  set(name: string, value: unknown): unknown;
  get(name: string): unknown;
  list(): unknown;
  delete(name: string): unknown;
}

function handle(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(k => !["ref", "range", "audience"].includes(k))) return false;
  const valid = typeof row.ref === "string" &&
    /^ucmem:\/\/local\/[a-f0-9]{32}\/[a-f0-9]{16}\/[a-f0-9]{32}\/e\/[a-f0-9]{32}\/r1$/.test(row.ref);
  return valid && (row.audience === undefined || row.audience === "private" || row.audience === "project")
    && (row.range === undefined || (Array.isArray(row.range) && row.range.length === 2
    && row.range.every(Number.isSafeInteger) && row.range[0] >= 0 && row.range[1] >= row.range[0]));
}

export function memoryContext(port: MemoryPort, vars: HandleStore) {
  let mutated = false;
  let calls = 0;
  const memory = Object.fromEntries(port.operations.map(method => [method, async (input = {}) => {
    if (++calls > 20) throw new Error("LIMIT");
    const { audience = "private", requestId, ...params } = input as Record<string, unknown>;
    if (audience !== "private" && audience !== "project") throw new Error("INVALID");
    if (requestId !== undefined && typeof requestId !== "string") throw new Error("INVALID");
    if (port.mutations.includes(method)) {
      if (mutated || !requestId) throw new Error("One mutation with a requestId per invocation.");
      mutated = true;
    }
    return await port.call(method, params, { audience, requestId });
  }]));
  return {
    memory,
    vars: {
      set(name: string, value: unknown) {
        // Snapshot before validation so getters cannot change bytes between checks.
        const saved: unknown = JSON.parse(JSON.stringify(value));
        if (!handle(saved)) throw new Error("Only exact evidence handles can be retained.");
        return vars.set(name, saved);
      },
      get: (name: string) => vars.get(name),
      list: () => vars.list(),
      delete: (name: string) => vars.delete(name),
    },
  };
}

export function memoryCatalog(port: MemoryPort, descriptions: Record<string, string>): SearchCatalog {
  const methods = Object.fromEntries(port.operations.map(method => [method, {
    title: method,
    description: descriptions[method] ?? method,
    category: port.mutations.includes(method) ? "mutation" : "query",
    sdkMethod: 'tb.memory.' + method,
  }]));
  return {
    publicTools: [{ name: "thoughtbox_execute", description: "Bound project memory queries and reports" }],
    operations: { memory: methods },
    resources: [], resourceTemplates: [], prompts: [],
  };
}
