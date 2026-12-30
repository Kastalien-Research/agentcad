// A program observation describes an external effect. It cannot provide
// JavaScript to the host or choose a shell, an evaluator or a verdict.
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { entryPoint, runApplication } from "../enforcement/application.mjs";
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
    .describe("Copy one exact approved argv array from managed_outcome."),
  scope: z.array(path).min(1).max(32).describe("The necessary implementation paths for this requirement."),
  absent: z.array(path).max(16).optional().describe("Remove these input files before every run, including candidates."),
  weak: z.enum(["exit-zero", "nonempty-stdout"]),
  expected: text.describe("Exact required stdout, including any final newline, after exit zero."),
  nearMissOutput: text.describe("Exact incorrect stdout after exit zero. A crash cannot qualify the check."),
  positive: edits,
  nearMiss: edits,
}).strict();

const distinct = values => new Set(values).size === values.length;
export function resolveProgram(original, item, id) {
  const { argv, scope, absent = [], weak, positive, nearMiss, expected, nearMissOutput } = item;
  const entry = entryPoint(argv);
  const refuse = message => { throw new Error(original.id + " " + message); };
  if (!path.safeParse(entry).success || entry.startsWith("-") || absent.includes(entry)) {
    refuse("Use an approved application with a repository-relative entry point.");
  }
  if (!expected.trim() || expected === nearMissOutput || weak === "nonempty-stdout" && !nearMissOutput.trim()) {
    refuse("Both examples must satisfy the weaker observation with different exact outputs.");
  }
  if (!distinct(scope) || !distinct(absent) || equal(positive, nearMiss)) {
    refuse("Supply distinct paths and contrasting examples.");
  }
  for (const edits of [positive, nearMiss]) {
    if (!distinct(edits.map(e => e.path)) || edits.some(e => !inScope(e.path, scope) || absent.includes(e.path))) {
      refuse("Example edits must be unique, in scope and separate from the absent inputs.");
    }
  }
  const destination = "stdout " + JSON.stringify({ argv, absent });
  return { id, span: original.span, method: "program", argv, scope, absent, weak, path: entry, destination,
    population: "complete UTF-8 stdout for one approved invocation", window: "launch through clean process exit",
    expected: [destination, expected], omit: 1, negativeCode: "mismatch", negative: [destination, nearMissOutput],
    examples: { good: positive, bad: nearMiss } };
}

// Build the same file export for each run. There is no checkout, shell
// expansion, inherited untracked file or mutable fixture on the host.
export function programInput(dir, tree, check, role) {
  const files = new Map(exportTree(dir, tree).map(file => [file.name, file]));
  for (const { path: name, text } of role ? check.examples[role] : []) {
    if (text === null) files.delete(name);
    else files.set(name, { name, mode: files.get(name)?.mode ?? 0o600, data: Buffer.from(text).toString("base64") });
  }
  for (const name of check.absent) files.delete(name);
  const names = [...files.keys()].sort();
  const folded = new Set(names.map(name => name.normalize("NFD").toLowerCase()));
  if (names.length > 1024 || folded.size !== names.length || names.some(name => name.split("/").slice(0, -1)
    .some((_, index, parts) => folded.has(parts.slice(0, index + 1).join("/").normalize("NFD").toLowerCase())))) {
    throw new Error("Conflicting or unsupported application paths.");
  }
  const bytes = names.reduce((n, name) => n + Buffer.byteLength(files.get(name).data, "base64"), 0);
  if (bytes > 8 * 1024 * 1024) throw new Error("Application outside export limits.");
  return { files: names.map(name => files.get(name)), args: check.argv };
}

export function collectProgram(check, { policy, dir, revision, role }) {
  const input = programInput(dir, revision, check, role);
  const { entry, stdout, uid } = runApplication(policy, input.files, input.args);
  return { actual: [check.destination, stdout], wire: {
    entry, argv: input.args, uid, revision, inputId: digest(input), exit: 0,
  } };
}

export function programWeak(check, actual, wire) {
  return wire?.exit === 0 && wire.entry === check.path && equal(wire.argv, check.argv) &&
    actual?.[0] === check.destination && typeof actual[1] === "string" &&
    (check.weak === "exit-zero" || check.weak === "nonempty-stdout" && !!actual[1].trim());
}
