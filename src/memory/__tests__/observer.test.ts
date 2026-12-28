import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it.each(["codex", "claude"])(
  "admits simultaneous %s callbacks in separate processes from one native session",
  async (host) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "uc-observer-")));
    const p = join(tmp, "project");
    const env = { ...process.env, NODE_NO_WARNINGS: "1", UNICOMPLEX_STATE_DIR: join(tmp, "state") };
    const cli = resolve("scripts/memory-observer.mjs");
    try {
      mkdirSync(p);
      const run = (...args: string[]) => execFileSync(process.execPath, args, { encoding: "utf8", env });
      run("plugins/unicomplex-impact/project.mjs", "enable", p);
      const profile = run(cli, "prepare", p, host).trim();
      const invoke = (hook_event_name: string, tool_use_id?: string) =>
        new Promise<string>((ok, fail) => {
          const child = spawn(process.execPath, [cli, "hook", profile], { cwd: p, env });
          let stderr = "";
          child.stderr.on("data", (s) => (stderr += s));
          child.on("error", fail);
          child.on("exit", (code) => (code ? fail(new Error(stderr)) : ok(stderr)));
          child.stdin.end(
            JSON.stringify({
              session_id: "one",
              hook_event_name,
              cwd: p,
              turn_id: "turn",
              tool_name: "Bash",
              tool_use_id,
              tool_input: { command: "secret unreviewed command" },
              tool_response: "secret result",
              transcript_path: "secret file",
            }),
          );
        });
      expect(await invoke("SessionStart")).toEqual("");
      for (const kind of ["PreToolUse", "PostToolUse"]) {
        expect(await Promise.all(["a", "b", "c", "d"].map((k) => invoke(kind, k)))).toEqual(["", "", "", ""]);
      }
      expect(await invoke("PreToolUse", "a")).toEqual("");
      const result = run(cli, "inspect", profile);
      expect(result).not.toContain("secret");
      const { events, sessions } = JSON.parse(result);
      expect(sessions).toHaveLength(1);
      expect(events).toHaveLength(9);
      expect(events.map((e: any) => e.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      for (const kind of ["proposal", "returned"]) {
        expect(new Set(events.filter((x: any) => x.kind === kind).map((x: any) => x.call)).size).toBe(4);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  30000,
);
