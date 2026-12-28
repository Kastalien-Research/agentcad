// Explicit, isolated host observer profile. Never installed by project setup.
// A separate launcher provisions one project, one client and one session tree.
import "tsx/esm";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const { Desk, homeFor, opaque, requireThat, uuid } = await import("../src/memory/base.ts");
const { Archive } = await import("../src/memory/vault.ts");
const [mode, arg, host] = process.argv.slice(2);

if (mode === "prepare") {
  const p = projectLocation(arg);
  requireThat(process.env.UNICOMPLEX_STATE_DIR && p.id && p.file && existsSync(p.file));
  requireThat(["codex", "claude"].includes(host));
  const home = Desk.initialize(p, { features: ["capture", "publish", "project"] });
  const d = new Desk(home);
  try {
    new Archive(d).provision();
    d.exec(
      "CREATE TABLE observer(host TEXT, worktree TEXT, root TEXT, deadline INTEGER, native TEXT, reader TEXT); CREATE TABLE writers(child TEXT PRIMARY KEY,token TEXT)",
    );
    const deadline = Date.now() + 3_600_000;
    const reader = d.bind({
      host: "cooperating",
      native: uuid(),
      actor: "successor",
      adapter: "inspection-1",
      tree: "fixture",
      worktree: p.worktree,
      environment: "local",
      toolVersion: "observation-1",
      expires: deadline,
    });
    d.run(
      "INSERT INTO observer VALUES(?,?,?,?,NULL,?)",
      host,
      p.worktree,
      p.root,
      deadline,
      d.issue(reader, "reader", ["project"]),
    );
    const profile = join(home, "observer.json");
    writeFileSync(profile, JSON.stringify({ home, issuer: d.config.issuer }), { mode: 0o600, flag: "wx" });
    console.log(profile);
  } finally {
    d.close();
  }
} else {
  const config = JSON.parse(readFileSync(arg, "utf8"));
  const d = new Desk(config.home);
  const archive = new Archive(d);
  try {
    requireThat(config.issuer === d.config.issuer);
    const setup = d.one("SELECT * FROM observer");
    if (mode === "hook") {
      const input = JSON.parse(readFileSync(0, "utf8"));
      const p = projectLocation(input.cwd);
      requireThat(
        p.id === d.config.project &&
          p.root === setup.root &&
          p.worktree === setup.worktree &&
          realpathSync(homeFor(p)) === realpathSync(config.home) &&
          Date.now() < setup.deadline,
      );
      const event = input.hook_event_name;
      const child = input.agent_id ?? "";
      const native = input.session_id;
      const token = d.tx(() => {
        if (event === "SessionStart" && !child && native)
          d.run("UPDATE observer SET native=? WHERE native IS NULL", native);
        requireThat(native && d.one("SELECT native FROM observer").native === native);
        const prior = d.one("SELECT token FROM writers WHERE child=?", child);
        if (prior) return prior.token;
        const sid = d.bind({
          host: setup.host,
          actor: uuid(),
          native,
          child,
          expires: setup.deadline,
          adapter: setup.host + "-metadata-1",
          tree: "fixture",
          worktree: p.worktree,
          environment: "local",
          toolVersion: "observation-1",
        });
        const credential = d.issue(sid, "host", ["capture", "publish", "project"]);
        d.run("INSERT INTO writers VALUES(?,?)", child, credential);
        return credential;
      });
      const kind = new Map([
        [
          "SessionStart",
          input.source === "resume" ? "resumed" : ["compact", "clear"].includes(input.source) ? "reset" : "started",
        ],
        ["PostCompact", "reset"],
        ["PreToolUse", "proposal"],
        ["PostToolUse", "returned"],
        ["PostToolUseFailure", "error"],
        ["Stop", "stopped"],
        ["SessionEnd", "closed"],
      ]).get(event);
      requireThat(kind);
      const pseudonym = (value) => (value ? opaque(d.config.secret, [native, child, value]) : undefined);
      const call = pseudonym(input.tool_use_id);
      const turn = pseudonym(input.turn_id ?? input.prompt_id);
      const names = new Set([
        "Bash",
        "Edit",
        "Write",
        "Read",
        "MultiEdit",
        "NotebookEdit",
        "apply_patch",
        "Grep",
        "Glob",
      ]);
      const tool = input.tool_name ? (names.has(input.tool_name) ? input.tool_name : "other") : undefined;
      const nonce = call ? pseudonym([kind, call]) : uuid();
      archive.append(token, "project", [
        { kind, turn, call, tool, nonce, action: call ?? (kind === "proposal" ? nonce : undefined) },
      ]);
    } else if (mode === "inspect") {
      const result = archive.access(setup.reader, "project", ["reader"], [], (v) => ({
        sessions: v.d.all("SELECT session,actor,host,adapter,closed,partial FROM v.streams"),
        events: v.d.all(
          "SELECT session,kind,ordinal,turn,call,fidelity,provenance,json_extract(fields,'$.tool') AS tool FROM v.events ORDER BY seq",
        ),
        coverage: "only received callbacks, no arguments or bodies, returns do not establish execution",
      }));
      console.log(JSON.stringify(result));
    } else throw Error("Expected prepare, hook or inspect.");
  } catch (e) {
    if (mode !== "hook") throw e;
    // Independent observation must never grant or deny an edit.
    console.error("Unicomplex observation unavailable. Coverage is incomplete.");
  } finally {
    d.close();
  }
}
