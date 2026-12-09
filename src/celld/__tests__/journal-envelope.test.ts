import { expect, it, vi } from "vitest";
import { createCelldClient } from "../client.js";

it("keeps a missing journal array retryable at the caller's last accepted position", async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ count: 0 }))
    .mockResolvedValueOnce(Response.json({ count: 0, events: [] }));
  const client = createCelldClient({ endpoints: ["http://cell.test"], timeoutMs: 1000, fetchImpl });

  await expect(client.events("workspace", 13, 5)).rejects.toMatchObject({
    code: "CELLD_UNAVAILABLE",
    retryable: true,
    details: { workspaceId: "workspace", after: 13 },
  });
  await expect(client.events("workspace", 13, 5)).resolves.toEqual({ count: 0, events: [] });
  const journalUrl = "http://cell.test/v1/workspaces/workspace/events?after=13&limit=5";
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([journalUrl, journalUrl]);
});
