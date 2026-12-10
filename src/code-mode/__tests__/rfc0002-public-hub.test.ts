import { describe, expect, it } from "vitest";
import { EXECUTE_TOOL } from "../execute-tool.js";
import { buildSearchCatalog } from "../search-index.js";
import { SearchTool } from "../search-tool.js";

describe("RFC 0002 public Hub contract", () => {
  it("publishes the SDK arguments for resolving and reading work", () => {
    const sdk = EXECUTE_TOOL.description;
    expect(sdk).toMatch(/updateProblem\(args: \{[^}]*output\?: Record<string, unknown>/);
    expect(sdk).toMatch(/listImpacts\(args: \{[^}]*agentId\?: string[^}]*targetAgentId\?: string/);
    expect(sdk).toMatch(/readWorkspaceEvents\(args: \{[^}]*agentId\?: string/);
  });

  it("discovers schemas for resolving work and reading another owner's impact", async () => {
    const search = new SearchTool(buildSearchCatalog());
    const response = await search.handle({
      code: `async () => {
        const { update_problem, list_impacts, read_workspace_events } = catalog.operations.hub;
        return { update_problem, list_impacts, read_workspace_events };
      }`,
    });
    const result = JSON.parse(response.content[0].text);
    expect(result.error).toBeUndefined();
    const { update_problem, list_impacts, read_workspace_events } = result.result;
    expect(update_problem).toMatchObject({
      sdkMethod: "tb.hub.updateProblem",
      inputSchema: { properties: { output: { type: "object", additionalProperties: true } } },
    });
    expect(update_problem.inputSchema.required).not.toContain("output");
    expect(list_impacts).toMatchObject({
      sdkMethod: "tb.hub.listImpacts",
      inputSchema: { properties: { agentId: { type: "string" }, targetAgentId: { type: "string" } } },
    });
    expect(read_workspace_events).toMatchObject({
      sdkMethod: "tb.hub.readWorkspaceEvents",
      inputSchema: { properties: { agentId: { type: "string" } } },
    });
  });
});
