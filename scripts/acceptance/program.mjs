// A program observation describes an external effect. It cannot provide
// JavaScript to the host or choose a shell, an evaluator or a verdict.
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { entryPoint, explainExit, runApplication } from "../enforcement/application.mjs";
import { checkDependencies } from "../enforcement/dependencies.mjs";
import { exportTree } from "../enforcement/snapshot.mjs";
import { inScope, path } from "../workers/protocol.mjs";
import { digest } from "./files.mjs";

const text = z.string().max(32000).refine(s => Buffer.from(s).toString() === s && Buffer.byteLength(s) <= 32000,
  "Expected bounded UTF-8 text.");
const edits = z.array(z.object({ path, text: text.nullable() }).strict()).max(16)
  .describe("Replace or create these UTF-8 files against the original base. Null deletes a file. Empty uses the base.");
export const program = z.object({
  id: z.string().regex(/^line-[1-9][0-9]*$/),
  method: z.literal("program"),
  argv: z.array(z.string().min(1).max(1024).regex(/^[a-zA-Z0-9_./:=+-]+$/)).min(1).max(12)
    .describe("Use an approved invocation. Only a bare entry point permits extra arguments after the script."),
  scope: z.array(path).min(1).max(32).describe("The necessary implementation paths for this requirement."),
  absent: z.array(path).max(16).optional().describe("Remove these input files before every run, including candidates."),
  inputs: z.array(z.object({ path, text }).strict()).max(16).optional()
    .describe("Fixed input files for all runs. Separate them from candidate code and edited paths."),
  weak: z.enum(["exit-zero", "exit-code", "nonempty-stdout", "nonempty-stderr"]),
  expectedExit: z.number().int().min(0).max(255).optional().describe("Both examples and every candidate must exit with this status. Default 0."),
  expected: text.describe("Exact required stdout, including any final newline. May be empty when checking stderr."),
  nearMissOutput: text.describe("Exact near-miss stdout at the same exit status."),
  expectedStderr: text.optional().describe("Optional exact stderr. Include nearMissStderr too."),
  nearMissStderr: text.optional(),
  positive: edits,
  nearMiss: edits,
}).strict();

const distinct = values => new Set(values).size === values.length;
const fold = name => name.normalize("NFD").toLowerCase();
const conflict = (left, right) => inScope(fold(left), [fold(right)]) || inScope(fold(right), [fold(left)]);
export function requireIndependentInputs(checks, scope) {
  const protectedPaths = [...scope, ...checks.filter(c => c.method === "program").map(c => c.path)];
  for (const c of checks) if (c.inputs?.some(file => protectedPaths.some(p => conflict(file.path, p)))) {
    throw new Error(c.id + " fixed input conflicts with a mandatory application or implementation path.");
  }
}

export function resolveProgram(original, item, id) {
  const { argv, scope, absent = [], weak, positive, nearMiss, expected, nearMissOutput } = item;
  const { inputs = [], expectedExit = 0, expectedStderr, nearMissStderr } = item;
  const entry = entryPoint(argv);
  const refuse = message => { throw new Error(original.id + " " + message); };
  if (!path.safeParse(entry).success || entry.startsWith("-") || absent.some(name => conflict(entry, name))) {
    refuse("Use an approved application with a repository-relative entry point.");
  }
  const inputPaths = inputs.map(file => file.path);
  if (inputPaths.some((name, i) => [entry, ...scope, ...absent, ...inputPaths.slice(0, i)].some(p => conflict(name, p)))) {
    refuse("Keep fixed inputs separate from executable, implementation, missing and other input paths.");
  }
  if ((expectedStderr === undefined) !== (nearMissStderr === undefined) ||
      !(expected.trim() || expectedStderr?.trim()) || expected === nearMissOutput && expectedStderr === nearMissStderr ||
      weak === "exit-zero" && expectedExit !== 0 ||
      weak === "nonempty-stdout" && !(expected.trim() && nearMissOutput.trim()) ||
      weak === "nonempty-stderr" && !(expectedStderr?.trim() && nearMissStderr?.trim())) {
    refuse("Both examples must exit with the declared status and satisfy the weaker observation with different exact outputs.");
  }
  if (!distinct(scope.map(fold)) || !distinct(absent.map(fold)) || equal(positive, nearMiss)) {
    refuse("Supply distinct paths and contrasting examples.");
  }
  for (const edits of [positive, nearMiss]) {
    if (!distinct(edits.map(e => fold(e.path))) ||
        edits.some(e => !inScope(e.path, scope) || absent.some(name => conflict(e.path, name)))) {
      refuse("Example edits must be unique, in scope and separate from the absent inputs.");
    }
  }
  const destination = (expectedStderr === undefined ? "stdout " : "stdout and stderr ") +
    JSON.stringify({ argv, absent, ...(inputs.length && { inputs: digest(inputs) }) });
  const output = (stdout, stderr) => [destination, stdout, ...(stderr === undefined ? [] : [stderr])];
  return { id, span: original.span, method: "program", argv, scope, absent, weak, path: entry, destination,
    ...(inputs.length && { inputs }), ...(expectedExit && { expectedExit }),
    population: expectedStderr === undefined ? "complete UTF-8 stdout for one approved invocation" :
      "complete UTF-8 stdout and stderr for one approved invocation", window: "launch through clean process exit",
    expected: output(expected, expectedStderr), omit: 1, negativeCode: "mismatch", negative: output(nearMissOutput, nearMissStderr),
    examples: { good: positive, bad: nearMiss } };
}

// Build the same file export for each run. There is no checkout, shell
// expansion, inherited untracked file or mutable fixture on the host.
export function programInput(dir, tree, check, role, policy) {
  const original = exportTree(dir, tree);
  // Neither an input overlay nor an absent-file rule may hide a changed
  // dependency declaration on the unmodified candidate.
  if (policy) checkDependencies(policy, original);
  const files = new Map(original.map(file => [file.name, file]));
  for (const { path: name, text } of role ? check.examples[role] : []) {
    if (text === null) files.delete(name);
    else {
      // A direct invocation needs an executable example. This loop never
      // runs on a candidate. Its mode comes exclusively from the Git tree.
      const direct = check.argv[0] === "./" + name;
      const mode = direct ? 0o700 : files.get(name)?.mode ?? 0o600;
      files.set(name, { name, mode, data: Buffer.from(text).toString("base64") });
    }
  }
  for (const name of check.absent) files.delete(name);
  for (const { path: name, text } of check.inputs ?? []) {
    files.set(name, { name, mode: 0o400, data: Buffer.from(text).toString("base64") });
  }
  const names = [...files.keys()].sort();
  const folded = new Set(names.map(fold));
  if (names.length > 1024 || folded.size !== names.length || names.some(name =>
    check.absent.some(missing => conflict(name, missing)) || name.split("/").slice(0, -1)
      .some((_, index, parts) => folded.has(fold(parts.slice(0, index + 1).join("/")))))) {
    throw new Error("Conflicting or unsupported application paths.");
  }
  const bytes = names.reduce((n, name) => n + Buffer.byteLength(files.get(name).data, "base64"), 0);
  if (bytes > 8 * 1024 * 1024) throw new Error("Application outside export limits.");
  return { files: names.map(name => files.get(name)), args: check.argv };
}

// Observe only an ordinary process exit. A signal, spawn failure or
// unexpected status is never a clean negative control.
export function programOutput(check, { error, status, signal, stdout, stderr }) {
  if (error) throw error;
  if (signal) throw new Error("Application terminated by signal.");
  if (status !== (check.expectedExit ?? 0)) {
    explainExit(stderr);
    throw Object.assign(new Error("Unexpected application exit code."), { code: "UNEXPECTED_EXIT", wire: { exit: status } });
  }
  const decode = data => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  return [check.destination, decode(stdout), ...(check.expected.length === 3 ? [decode(stderr)] : [])];
}

export function collectProgram(check, { policy, dir, revision, role }) {
  const input = programInput(dir, revision, check, role, policy);
  const original = revision === policy.base && role && !check.examples[role].length &&
    !check.absent.length && !check.inputs?.length;
  const result = runApplication(policy, input.files, input.args, original ? "base" : role ? "example" : "candidate");
  if (!equal(check.environment, result.environment)) throw new Error("Application environment changed.");
  return { actual: programOutput(check, result), wire: {
    entry: result.entry, argv: input.args, uid: result.uid, revision, inputId: digest(input), exit: result.status,
    ...(result.environment && { environment: result.environment, sourceId: digest(result.source) }),
  } };
}

export function programWeak(check, actual, wire) {
  return wire?.exit === (check.expectedExit ?? 0) && wire.entry === check.path && equal(wire.argv, check.argv) &&
    equal(wire.environment, check.environment) &&
    actual?.[0] === check.destination && typeof actual[1] === "string" &&
    (check.weak === "exit-code" || check.weak === "exit-zero" && wire.exit === 0 ||
      check.weak === "nonempty-stdout" && !!actual[1].trim() ||
      check.weak === "nonempty-stderr" && !!actual[2]?.trim());
}
