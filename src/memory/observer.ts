// Optional second hook. No wiki hook ownership, transcript reads, prompts,
// commands or arbitrary result capture. Silence stdout on every path.
import { readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { canonical, fingerprint, id, requireThat, transact, uid } from "./authority.js";
import { type Observation } from "./events.js";
import { ingest } from "./intake.js";

const phases = new Map<string, Observation["kind"]>([
  ["SessionStart", "start"],
  ["SessionEnd", "close"],
  ["PostCompact", "reset"],
  ["PreToolUse", "proposal"],
  ["PostToolUse", "returned"],
  ["PostToolUseFailure", "error"],
  ["Stop", "stop"],
]);
function approvedLine(value: unknown) {
  const output = typeof value === "string" ? value : (value as { stdout?: unknown } | null)?.stdout;
  if (typeof output !== "string" || output.length > 16384) return;
  // Explicitly labeled one-line public probe output. Never retain the rest.
  return output.split(/\r?\n/).find((line) => /^UC_OBSERVATION [A-Za-z0-9 ,.%-]{1,240}$/.test(line));
}
function observe(file: string, input: Record<string, unknown>) {
  transact(file, "capture", (ctx) => {
    const session = id.parse(input.session_id);
    const event = id.parse(input.hook_event_name);
    const kind = phases.get(event);
    const a = ctx.grant;
    requireThat(kind && typeof input.cwd === "string" && (!input.agent_id || input.agent_id === a.child));
    const rel = relative(a.tree, realpathSync(input.cwd));
    requireThat(!rel.startsWith("..") && a.child === input.agent_id, "UNAUTHENTICATED");
    // An owner may reserve exactly one launch with an unused session nonce.
    if (a.session.startsWith("reserve-")) {
      requireThat(event === "SessionStart", "UNAUTHENTICATED");
      a.session = session;
      ctx.db.prepare("UPDATE grants SET grant_json=? WHERE identity=?").run(canonical(a), ctx.identity);
    }
    requireThat(a.session === session, "UNAUTHENTICATED");
    const call = input.tool_use_id ? id.parse(input.tool_use_id) : undefined;
    const tool = input.tool_name ? id.parse(input.tool_name) : undefined;
    const turn = (input.turn_id ?? input.prompt_id) as string | undefined;
    const native = call ? fingerprint([call, event]) : uid();
    const text =
      (kind === "returned" || kind === "error") && tool === "Bash"
        ? approvedLine(input.tool_response)
        : undefined;
    const phase =
      kind !== "start"
        ? kind
        : input.source === "resume"
          ? "resume"
          : input.source === "compact" || input.source === "clear"
            ? "reset"
            : "start";
    ingest(
      ctx,
      { kind: phase, native, call, action: call, tool, turn, text, fidelity: text ? "redacted" : undefined },
      native,
    );
  });
}
const file = process.env.UNICOMPLEX_CAPTURE;
if (file) {
  try {
    const raw = readFileSync(0);
    requireThat(raw.length <= 2 * 1024 * 1024);
    observe(file, JSON.parse(raw.toString()));
  } catch {
    process.stderr.write("Unicomplex observer unavailable. History coverage is partial.\n");
  }
}
