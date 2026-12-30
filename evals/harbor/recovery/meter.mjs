// Counts only. Responses can include multiple tool-use blocks for the same
// Claude message, or repeated Codex usage snapshots for one request.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";

export const models = { codex: "gpt-6.3-astra", claude: "claude-opus-5-5" };
export const effort = "medium";
const count = z.number().int().nonnegative().safe();
const usage = z.object({ input: count, cached: count, output: count,
  short: count.optional(), extended: count.optional(), created: count.optional() }).strict();
const binding = z.object({ type: z.literal("binding"), session: z.string().uuid(), model: z.string(),
  effort: z.literal(effort) }).strict();
const update = z.object({ type: z.enum(["request", "total"]), usage,
  id: z.string().max(256).optional(), estimated: z.number().finite().nonnegative().optional() }).strict();

export function claudeUsage(usage) {
  const { input_tokens: fresh, output_tokens: output, cache_read_input_tokens: cached = 0,
    cache_creation_input_tokens: created = 0, cache_creation } = usage;
  return { input: fresh + cached + created, output, cached, created,
    short: cache_creation?.ephemeral_5m_input_tokens, extended: cache_creation?.ephemeral_1h_input_tokens };
}

export function difference(now, before = {}) {
  const delta = {};
  for (const key of ["input", "cached", "output"]) {
    delta[key] = now[key] - (before[key] ?? 0);
    assert.ok(delta[key] >= 0, "Non-monotone thread usage");
  }
  assert.ok(delta.input >= delta.cached);
  return delta;
}

export function meter(client) {
  const requests = new Map();
  const result = { requests: [] };
  let last;
  function receive(name, data) {
    assert.equal(name, "meter");
    if (data.type === "binding") {
      const { session, model, effort } = binding.parse(data);
      assert.equal(model, models[client]);
      assert.ok(!result.session || result.session === session);
      Object.assign(result, { model, effort, session });
      return;
    }
    const { type, id, usage: now, estimated } = update.parse(data);
    assert.ok(now.cached + (now.created ?? 0) <= now.input);
    if (client === "codex") {
      assert.equal(type, "request");
      const delta = difference(now, last);
      if (delta.input || delta.output) requests.set(requests.size, delta);
      last = now;
      result.usage = now;
    } else if (type === "request") {
      assert.ok(id);
      requests.set(createHash("sha256").update(id).digest("hex"), now);
    } else {
      result.usage = now;
      result.estimated = estimated;
    }
    result.requests = [...requests.values()];
  }
  return { receive, result };
}
