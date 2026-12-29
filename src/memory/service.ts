import { realpathSync } from "node:fs";
import { z } from "zod";
import { atomic } from "./control.js";
import type { Context, Login } from "./control.js";
import { canonical, check, fault, id, sha, uid } from "./common.js";
import { capture, publish, suppress, withdraw } from "./intake.js";
import type { Capture } from "./intake.js";
import { coordinate } from "./coordination.js";
import { readable, readPage } from "./reader.js";
import { registry, registryOps } from "./registry.js";
import { Vault } from "./vault.js";
import { exposure } from "./state.js";

export const protocol = "uc.memory/1";
export const request = z
  .object({ schema: z.literal(protocol), op: id, params: z.record(z.unknown()).default({}), requestId: id })
  .strict();
type Params = Record<string, unknown>;
const reads = [
  "investigate",
  "sessions",
  "turns",
  "coverage",
  "read",
  "search",
  "sources",
  "query",
  "state",
  "suggest",
  "select",
  "describe",
  "neighbors",
  "modules",
];
const exchanges = [
  "assign",
  "rule",
  "escalate",
  "followup",
  "confirm",
  "ask",
  "respond",
  "contact",
  "dispatch",
  "inbox",
  "thread",
  "obligations",
  "transport",
  "depend",
];
export const mutations = [
  "escalate",
  "followup",
  "confirm",
  "report",
  "ground",
  "challenge",
  "ask",
  "respond",
  "contact",
  "depend",
];

export function operations(c: Context) {
  const u = c.user;
  const allowed = ["capabilities"];
  const canRead = u.roles.includes("read") || (u.roles.includes("team") && c.enabled("team"));
  if (canRead)
    allowed.push(
      ...reads.filter((op) => {
        if (op === "query") return c.enabled("query");
        if (op === "state" || op === "suggest") return c.enabled("state");
        if (op === "modules") return c.enabled("modules");
        return true;
      }),
    );
  if (c.enabled("capture") && u.roles.includes("report")) allowed.push("ground", "report", "challenge");
  if (c.enabled("coordinate") && u.roles.includes("coordinate"))
    allowed.push(
      "ask",
      "respond",
      "contact",
      "depend",
      "escalate",
      "followup",
      "confirm",
      "inbox",
      "thread",
      "obligations",
    );
  return allowed;
}

function capabilities(c: Context, p: Params) {
  check(
    !p.required || (Array.isArray(p.required) && p.required.every((name) => operations(c).includes(name))),
    "UNSUPPORTED",
  );
  return {
    operations: operations(c),
    bodies: c.user.bodyKinds,
    queryDialect: c.enabled("query") ? "uc-select/1" : null,
    version: protocol,
    limits: { page: 50, exactBytes: 65536, queryWindow: 2000 },
    destination: c.user.destination,
    adapter: c.user.producer,
    host: c.user.host,
    coverage: ["bound callbacks only", "native tool outcomes unverified", "roster unknown"],
    automaticInjection: false,
    inlineGrounding: "cooperating hosts only",
    separateGround: true,
  };
}

function invoke(c: Context, op: string, p: Params, key: string) {
  for (const field of [
    "principal",
    "grant",
    "roles",
    "authority",
    "token",
    "destination",
    "agentId",
    "identity",
    "path",
    "root",
    "host",
    "native",
    "actorId",
    "expires",
    "producer",
  ]) {
    check(!Object.hasOwn(p, field));
  }
  if (op === "capabilities") return capabilities(c, p);
  if (reads.includes(op)) return readPage(c, op, p);
  if (registryOps.includes(op)) return registry(c, op, p, key);
  if (exchanges.includes(op)) return coordinate(c, op, p, key);
  switch (op) {
    case "checkReceipt": {
      const requestId = id.parse(p.key);
      const hit = c.one<{ value: string }>(
        "SELECT value FROM receipts WHERE grant_id=? AND key=?",
        c.user.grant,
        requestId,
      );
      if (hit) {
        c.feature("coordinate");
        return { status: "committed", receipt: JSON.parse(hit.value) };
      }
      c.feature("capture");
      c.require("observer", "executor", "report", "curator", "importer");
      const lane = z.enum(["private", "project"]).default("private").parse(p.audience);
      if (lane === "project") {
        c.feature("team");
        c.require("team");
      }
      const v = new Vault(c, lane);
      const stream = lane === "project" ? v.mask(c.user.stream) : c.user.stream;
      const row = v.one<{ eid: string | null }>(
        "SELECT eid FROM v.intake WHERE stream=? AND nonce=?",
        stream,
        v.mask([stream, requestId]),
      );
      check(row?.eid, "UNAVAILABLE");
      return { status: "committed", ref: v.ref(v.event(row.eid).eid) };
    }
    case "capture": {
      c.require("observer", "executor");
      const data = p as Capture;
      check(!["journal", "claim", "challenge", "ground", "report", "curated"].includes(data.kind));
      return capture(c, data, key);
    }
    case "report":
    case "challenge":
    case "ground": {
      c.require("report");
      const kind = op === "report" ? z.enum(["report", "claim"]).default("report").parse(p.kind) : op;
      const { audience, ...fields } = p;
      return capture(
        c,
        { ...fields, kind } as Capture,
        key,
        z.enum(["private", "project"]).default("private").parse(audience),
      );
    }
    case "curate":
      c.require("curator");
      return capture(c, { ...p, kind: "curated" } as Capture, key);
    case "recordExposure":
      return exposure(readable(c, p.audience ?? "private"), p);
    case "publishEvidence":
      return publish(c, z.string().parse(p.ref));
    case "suppressSource":
      return suppress(c, id.parse(p.nativeKey));
    case "withdrawEvidence":
      return withdraw(
        c,
        z.string().parse(p.ref),
        z.enum(["private", "project"]).default("private").parse(p.audience),
      );
    case "sweep": {
      c.require("withdraw");
      const lane = z.enum(["private", "project"]).default("private").parse(p.audience);
      if (lane === "project") c.require("team");
      const v = new Vault(c, lane, false, true);
      return { pending: !!v.one("SELECT 1 FROM v.events WHERE expires<=?", c.clock()) };
    }
    case "rebuild":
      return readable(c, p.audience ?? "private").rotate();
    default:
      check(false, "UNSUPPORTED");
  }
}

export function call(login: Login, op: string, params: Params = {}, key: string = uid(), clock = Date.now) {
  id.parse(key);
  return atomic(login, (c) => invoke(c, op, params, key), clock);
}

export function handle(login: Login, raw: unknown, agentOnly = false) {
  let requestId: string | undefined;
  try {
    const r = request.parse(raw);
    requestId = r.requestId;
    return atomic(login, (c) => {
      if (agentOnly) check(operations(c).includes(r.op), "UNSUPPORTED");
      const data = invoke(c, r.op, r.params, r.requestId);
      const page =
        data && typeof data === "object" && "items" in data && "coverage" in data
          ? data
          : { items: [data], warnings: [], truncated: false };
      return { schema: protocol, requestId, ...page };
    });
  } catch (error) {
    return { schema: protocol, requestId, error: fault(error) };
  }
}

// Optional, independently installed observer. Never reads the transcript,
// command, tool output or wiki response. It has no permission decision output.
const nativeEvent = z.object({
  session_id: id,
  agent_id: id.optional(),
  turn_id: id.optional(),
  tool_use_id: id.optional(),
  cwd: z.string(),
  tool_name: z.string().optional(),
  hook_event_name: z.string(),
  source: z.string().optional(),
  session_start_kind: z.string().optional(),
});
export function observe(login: Login, raw: unknown, receipt = uid()) {
  const input = nativeEvent.parse(raw);
  return atomic(login, (c) => {
    c.require("observer");
    check(
      c.user.native === input.session_id &&
        c.user.child === input.agent_id &&
        c.user.tree === realpathSync(input.cwd),
      "UNAUTHENTICATED",
    );
    const source = input.session_start_kind ?? input.source;
    const kind = (
      {
        SessionStart:
          source === "resume" ? "resume" : source === "clear" || source === "compact" ? "reset" : "start",
        PreToolUse: "proposal",
        PostToolUse: "returned",
        PostToolUseFailure: "host_error",
        Stop: "stop",
        PostCompact: "reset",
        SessionEnd: "close",
      } as const
    )[
      input.hook_event_name as
        | "SessionStart"
        | "PreToolUse"
        | "PostToolUse"
        | "PostToolUseFailure"
        | "Stop"
        | "PostCompact"
        | "SessionEnd"
    ];
    check(kind, "UNSUPPORTED");
    const action = input.tool_use_id;
    const nativeKey = action
      ? sha(canonical([input.turn_id ?? null, input.hook_event_name, action, c.user.epoch]))
      : receipt;
    const tool = ["Bash", "apply_patch", "Edit", "Write", "Read", "MultiEdit"].find(
      (name) => name === input.tool_name,
    );
    return capture(c, { kind, tool, action, turn: input.turn_id, call: action, nativeKey }, nativeKey);
  });
}
