// The source and the committed comparison workload determine the population.
// The reviewed tree can only choose how to deliver it. Never run project code.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { digest, readTree } from "./files.mjs";

const name = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,47}$/i);
const value = z.string().min(1).max(128).regex(/^[^\r\n]+$/);
const comparison = z.object({ id: name, actual: value, expected: value }).strict();
const worker = z.object({ agent: name, parent: name.optional(), checks: comparison.array().min(1).max(8) }).strict();
const workload = z.object({ protocol: z.literal("uc.checks/1"), workers: worker.array().min(1).max(8) }).strict();
const detail = z.enum(["full", "metadata"]);
const archive = z.object({ protocol: z.literal("uc.archive/1"), parents: detail.or(z.literal("private")),
  children: detail.or(z.literal("private")) }).strict();
const trace = z.object({ protocol: z.literal("uc.trace/1"), flush: z.enum(["call", "resume"]), detail,
  visibility: z.enum(["during-run", "after-exit"]).default("during-run") }).strict();

function domain(line) {
  if (/^(Recover|Archive|Preserve) all workers['’] exact results( in order)?, including (children|child workers) and failed checks, after exit (without|with no) handoff\.?$/i.test(line)) return "archive";
  if (/^(Show|Record) (each|every) (invocation|call) in the (trace )?receiver (before resume|while paused), including (failures|failed calls)\.?$/i.test(line)) return "trace";
}

function resolveCheck(cwd, base, check, method) {
  const path = method + ".json";
  const settings = method === "archive" ? archive : trace;
  settings.parse(JSON.parse(readTree(cwd, base, path)));
  const { workers } = workload.parse(JSON.parse(readTree(cwd, base, "workload.json")));
  const [root, ...children] = workers;
  if (root.parent || children.some(w => w.parent !== root.agent) ||
      new Set(workers.map(w => w.agent)).size !== workers.length) throw new Error("Invalid worker hierarchy.");
  const rows = workers.flatMap(({ agent, checks }) => checks.map(({ id, actual, expected }) => ({
    agent, call: id, result: actual === expected ? "success" : "failure",
    payload: ["check " + id, "actual " + actual, "expected " + expected, ""].join("\n"),
    ...(method === "archive" && { automatic: true }),
  })));
  if (!rows.some(row => row.result === "failure") || new Set(rows.map(row => row.call)).size !== rows.length ||
      rows.length > 16 || (method === "archive" && !children.length)) throw new Error("Incomplete comparison workload.");
  const common = { ...check, method, path, workers, population: "workload.json " + digest(workers), negativeCode: "missing" };
  if (method === "archive") {
    return { ...common, destination: "project memory", window: "after all workers exit",
      weak: "all visible parent results match", expected: rows, omit: root.checks.length,
      substitution: rows.map(row => row.agent === root.agent ? row : { ...row, payload: null, automatic: false }) };
  }
  const opened = { run: digest(workers) };
  return { ...common, destination: "trace receiver", window: "before each resume",
    weak: "receiver sees the run", expected: [opened, ...rows], omit: 1,
    substitution: [opened, ...rows.map(row => ({ ...row, payload: null }))] };
}

export function bindWorkload(cwd, manifest) {
  const { source, base, scope } = manifest;
  const checks = manifest.checks.map(check => {
    if (check.expected) return check;
    const method = domain(source.slice(...check.span));
    if (!method || scope.includes(method + ".json") || scope.includes("workload.json")) return check;
    try {
      const resolved = resolveCheck(cwd, base, check, method);
      scope.push(resolved.path);
      return resolved;
    } catch { return check; } // No independent inventory or unsupported project.
  });
  return { ...manifest, checks };
}

export function collectWorkload(check, { stimulus, read, revision }) {
  const { workers, method, path } = check;
  const partial = stimulus && stimulus.length === check.omit;
  const full = stimulus && equal(stimulus, check.expected);
  const settings = method === "archive" ? archive : trace;
  const policy = settings.parse(!stimulus ? JSON.parse(read(path)) : method === "archive"
    ? { protocol: "uc.archive/1", parents: "full", children: partial ? "private" : full ? "full" : "metadata" }
    : { protocol: "uc.trace/1", flush: partial ? "resume" : "call", detail: partial || full ? "full" : "metadata" });
  const cwd = mkdtempSync(join(tmpdir(), "uc-observe-"));
  try {
    const program = fileURLToPath(new URL("./observe-workload.mjs", import.meta.url));
    const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), program], {
      cwd, env: { PATH: process.env.PATH }, timeout: 30000, encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"], input: JSON.stringify({ workers, policy }),
    });
    const { actual, wire } = JSON.parse(output);
    const commands = wire.launches.map(({ agent, call, exit, payload }) => ({
      agent, call, result: exit === 0 ? "success" : exit === 1 ? "failure" : "unknown", payload,
    }));
    const inventory = method === "archive" ? check.expected.map(({ automatic, ...row }) => row) : check.expected.slice(1);
    if (!equal(commands, inventory)) throw new Error("Independent launch inventory changed.");
    return { actual, wire: { ...wire, revision, policy } };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
