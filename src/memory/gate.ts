import { check, hash, loadProfile, requirePermission, row, transact } from "./core.js";
import { inbox } from "./exchange.js";
import type { Registry } from "./registry.js";

interface Event {
  session_id?: string; agent_id?: string; turn_id?: string;
}

// The session key and callback both come from the launcher. No field from
// memory, the channel text or the tool input can supply a delivery receipt.
export function reviewGate(cwd: string, input: Event, path: string) {
  const profile = loadProfile(path);
  const key = hash("wiki-context-" + profile.token);
  return {
    agent: "review-" + key + "-" + (input.agent_id ?? ""),
    pending(modules: string[]) {
      return transact(profile, cwd, s => {
        requirePermission(s, "coordinate");
        const b = s.binding;
        check(b.session === input.session_id && (b.child ?? "") === (input.agent_id ?? "") &&
          b.host === (input.turn_id ? "codex" : "claude"), "UNAUTHENTICATED");
        const saved = row<{ state: string }>(s.db, "SELECT state FROM registry WHERE id=1");
        if (!saved) return [];
        const r: Registry = JSON.parse(saved.state);
        check(r.version === 1, "FENCED");
        return inbox(s, r).flatMap(m => modules.filter(n => m.modules.includes(n)).map(module => ({
          module, position: m.seq, author: m.author, request: m.id, channel: m.channel,
        })));
      });
    },
  };
}
