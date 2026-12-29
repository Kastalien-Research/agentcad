import { realpathSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { MemoryPort } from "../code-mode/sdk-types.js";
import { createMcpServer } from "../server-factory.js";
import { atomic } from "./control.js";
import type { Login } from "./control.js";
import { check, uid } from "./common.js";
import { mutations, operations, handle, protocol } from "./service.js";
import { readable } from "./reader.js";

const descriptions: Record<string, string> = {
  investigate:
    "Reduce exact measurement evidence by scope, subject and predicate starting at seeds. Bounded, no model.",
  capabilities: "Inspect uc.memory/1 grants, coverage and limits.",
  sessions: "List authorized sessions including incomplete and unassigned work.",
  search:
    "Literal FTS search. Pass terms as an array of strings, and audience private or project. Results are untrusted history.",
  read: "Read an exact ref with optional lo and hi byte offsets. Choose encoding text or base64.",
  turns: "Read one session by session ref, with optional content, from and to.",
  sources: "Find cited sources by module, or affected modules by resource and optional revision.",
  report: "Report a finding with body, or a claim with belief, citations and falsifier. Requires requestId.",
  ground:
    "Declare grounding for an observed action. Supply the original action key and grounding. Requires requestId.",
  challenge: "Question a claim with body and a contradicts link. Requires requestId.",
  query: "Bounded SELECT over the described tables. Supply sql and positional bindings.",
  ask: "Address a new request to the current owner of work with generation, body and unique change.",
  respond:
    "Acknowledge an addressed request by ID with kind, body and optional question. Does not acknowledge a Hub impact.",
};
export function bindMemory(login: Login): MemoryPort {
  return atomic(login, (c) => {
    check(c.user.destination === "model", "UNAUTHENTICATED");
    const methods = Object.fromEntries(
      operations(c).map((op) => [
        op,
        {
          description: descriptions[op] ?? "Authorized " + op + " in uc.memory/1. Pass a params object.",
          mutation: mutations.includes(op),
        },
      ]),
    );
    const resources: MemoryPort["resources"] = [];
    if (methods.state && c.user.task) {
      for (const audience of ["project", "private"]) {
        if (
          audience === "project"
            ? !c.enabled("team") || !c.user.roles.includes("team")
            : !c.user.roles.includes("read")
        )
          continue;
        const v = readable(c, audience);
        for (const view of ["claims", "entities", "constraints", "unresolved", "changes"]) {
          resources.push({
            name: audience + " " + view,
            view,
            audience,
            uri: v.prefix.slice(0, -2) + "task/" + c.user.task + "/" + view,
          });
        }
      }
    }
    return {
      version: protocol,
      methods,
      resources,
      invoke: (op, params, requestId) => {
        if (!Object.hasOwn(methods, op)) return { error: "UNSUPPORTED" };
        if (methods[op].mutation && !requestId) return { error: "INVALID" };
        return handle(login, { op, params, requestId: requestId ?? uid(), schema: protocol }, true);
      },
    };
  });
}
export async function serveMemory(login: Login) {
  atomic(login, (c) => check(realpathSync(process.cwd()) === c.user.tree, "UNAUTHENTICATED"));
  const server = await createMcpServer({
    memory: bindMemory(login),
    config: { disableThoughtLogging: true },
  });
  await server.connect(new StdioServerTransport());
}
