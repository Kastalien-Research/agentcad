import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { z } from "zod";
import { check, hash, id, resource, transact, uid, type Data, type Profile } from "./core.js";
import { grounding } from "./event.js";
import { Broker, wire } from "./service.js";
import { registryCall } from "./registry.js";

function capture(broker: Broker, native: string, input: Data) {
  const receipt = broker.call({ schema: wire, op: "capture", requestId: native,
    params: { native, ...input } }, true).items[0] as Data;
  return receipt;
}

const action = z.object({
  action: id, turn: id, call: id, targets: z.array(resource).max(32), grounding,
  approveStdout: z.boolean().default(false), source: resource.optional(),
}).strict();

// This is a local operator command. No registry, memory, or MCP operation
// accepts an executable or invokes the launcher.
export function witness(profile: Profile, cwd: string, input: unknown, command: string[]) {
  const a = action.parse(input);
  const broker = new Broker(profile, cwd);
  const identity = transact(profile, cwd, s => s.binding);
  check(command.length > 0 && identity.host === "executor" && identity.destination === "service");
  const common = { action: a.action, turn: a.turn, call: a.call, source: a.source };
  const key = hash(JSON.stringify([a.action, a.call]));
  const proposal = capture(broker, "p-" + key, { ...common, kind: "proposal",
    grounding: a.grounding, targets: a.targets });
  const dispatch = capture(broker, "d-" + key, { ...common, kind: "dispatch",
    edges: [{ relation: "based_on", target: proposal.ref }] });
  check(!dispatch.replayed, "RECONCILE");
  const result = spawnSync(command[0], command.slice(1), {
    cwd, env: { PATH: process.env.PATH }, timeout: 30_000, maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL",
  });
  const terminal = result.error || result.signal ? "unknown" : result.status === 0 ? "success" : "failure";
  const event = { ...common, kind: "test_result", result: terminal,
    edges: [{ relation: "observed_from", target: dispatch.ref }] };
  const stdout = result.stdout && a.approveStdout && !result.error ? result.stdout : undefined;
  let receipt;
  try {
    receipt = capture(broker, "r-" + key, { ...event, text: stdout ?
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout) : undefined });
  } catch {
    // A withheld body must not erase the fact of a failed test.
    receipt = capture(broker, "r-" + key, event);
  }
  return { terminal, proposal: proposal.ref, outcome: receipt.ref, publication: receipt.publication,
    fidelity: receipt.fidelity, exitCode: result.status };
}

const native = z.object({
  cwd: z.string(), session_id: id, agent_id: id.optional(), turn_id: id.optional(),
  source: id.optional(), prompt_id: id.optional(), parent_tool_use_id: id.optional(), is_interrupt: z.boolean().optional(),
  hook_event_name: z.enum(["SessionStart", "PreToolUse", "PostToolUse", "PostToolUseFailure",
    "PostCompact", "Stop", "SessionEnd"]),
  tool_use_id: id.optional(), tool_name: id.optional(), tool_input: z.object({ file_path: z.string().optional() }).optional(),
});

// Separate, opt-in observer. Keep hook outputs out of this path altogether:
// they can contain secrets and the private wiki's complete decision records.
export function observe(profile: Profile, input: unknown) {
  const h = native.parse(input);
  const cwd = realpathSync(h.cwd);
  const binding = transact(profile, cwd, s => s.binding);
  check(["claude", "codex"].includes(binding.host) && h.session_id === binding.session &&
    (h.agent_id ?? "") === (binding.child ?? "") && binding.destination === "service", "UNAUTHENTICATED");
  // A stopped turn can be followed by another prompt. Only a SessionEnd
  // callback is a close. Child patch IDs and their enclosing shells stay distinct.
  const start = h.source === "resume" ? "resume" : h.source === "clear" ? "reset" :
    h.source === "compact" ? "compact" : "open";
  const kind = { SessionStart: start, PreToolUse: "proposal", PostToolUse: "return",
    PostToolUseFailure: h.is_interrupt ? "cancellation" : "error",
    PostCompact: "compact", Stop: "stop", SessionEnd: "close" }[h.hook_event_name];
  const target = h.tool_input?.file_path && relative(binding.tree, resolve(cwd, h.tool_input.file_path));
  const targets = target && resource.safeParse(target).success ? [target] : [];
  const call = h.tool_use_id;
  if (h.hook_event_name === "PostToolUse" && h.tool_name === "Read" && call) {
    for (const r of binding.references.filter(item => item.file === target)) {
      const record = { family: r.family, edition: r.edition, work: r.work, kind: "opened", evidence: call };
      transact(profile, cwd, s => registryCall(s, "reference", record, hash(JSON.stringify(record))));
    }
  }
  if (!binding.permissions.includes("capture") || !binding.classes.includes(kind)) return;
  if (kind === "proposal") check(call, "INCOMPLETE");
  return capture(new Broker(profile, cwd), call ? hash(JSON.stringify([call, kind])) : uid(), {
    kind, turn: h.turn_id ?? h.prompt_id, call, parentCall: h.parent_tool_use_id, action: call, step: h.tool_name,
    targets: kind === "proposal" ? targets : undefined,
    result: kind === "error" ? "failure" : undefined,
  });
}
