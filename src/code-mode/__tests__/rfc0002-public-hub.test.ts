import { describe, expect, it } from "vitest";
import { checkSchemas, checkSignatures } from "../../../graders/rfc0002/setup.mjs";
import { EXECUTE_TOOL } from "../execute-tool.js";
import { buildSearchCatalog } from "../search-index.js";
import { SearchTool } from "../search-tool.js";

describe("RFC 0002 public Hub contract", () => {
  it("type-checks structured output and explicit callers against the published SDK", () => {
    checkSignatures(EXECUTE_TOOL.description);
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
    checkSchemas(result.result);
  });
});
