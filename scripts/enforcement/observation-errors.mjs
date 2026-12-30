// Only fixed messages and bounded numbers cross the verifier boundary. No raw
// output, private paths or guest-controlled exception strings reach a caller.
const messages = {
  DEPENDENCY_CHANGE: "The lockfile or dependency list changed. The owner must approve a new dependency base.",
  DEPENDENCY_LOCK: "Dependencies need a frozen package-lock.json or pnpm-lock.yaml at the approved base.",
  DEPENDENCY_LAYOUT: "Use a single supported npm or pnpm root with registry packages and a frozen lockfile.",
  DEPENDENCY_INSTALL: "Could not install packages from the approved frozen lockfile with scripts disabled. Check the package manager, lock and available packages.",
  DEPENDENCY_CACHE: "The read-only package tree is unavailable, writable or changed. Restore the approved packages before retrying.",
  DEPENDENCY_MISSING: "The program could not load a package or module. Check the approved dependencies and build output.",
  BUILD_FAILED: "The build failed on the proposed example. Check the example source and the configured build.",
  BUILD_BASE: "The build failed on the approved base. Check the build command and the pinned dependencies.",
  BUILD_CANDIDATE: "The build failed on this candidate. Check the edited source using the configured build command.",
  BUILD_TIMEOUT: "The configured application build timed out.",
  BUILD_MISSING: "Application entry point is missing. Check the approved program path or configure a build in the private verifier policy.",
  ENTRY_MODE: "The direct command is missing execute permission. Check its Git mode or use an approved interpreter.",
  BUILD_OUTPUT: "The configured build did not produce a safe, readable application entry point.",
};

// Accept a bounded compiler code and coordinates, never message text or
// paths from a build. Even this diagnostic is untrusted and has no role
// in deciding success.
export function compilerDiagnostic(output) {
  const match = /\((\d{1,7}),(\d{1,7})\): error TS(\d{3,6}):/.exec(output);
  if (match) return { line: Number(match[1]), column: Number(match[2]), number: Number(match[3]) };
}

export function observationError(code, compiler) {
  if (!Object.hasOwn(messages, code)) throw new Error("Unknown observation failure.");
  const detail = { code, compiler };
  return Object.assign(new Error(observationReason(detail)), detail);
}

export function observationReason(error) {
  if (!Object.hasOwn(messages, error?.code)) return;
  const message = messages[error.code];
  const { line, column, number } = error.compiler ?? {};
  if (!error.code.startsWith("BUILD_") ||
      ![line, column, number].every(n => Number.isSafeInteger(n) && n > 0 && n < 10000000)) return message;
  return message + " Untrusted compiler diagnostic TS" + number + " at line " + line + ", column " + column + ".";
}
