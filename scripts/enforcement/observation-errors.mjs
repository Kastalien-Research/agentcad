// Only these fixed diagnostics cross the verifier boundary. No subprocess
// output, private paths or guest-controlled exception strings reach a caller.
const messages = {
  DEPENDENCY_CHANGE: "The lockfile or dependency list changed. The owner must approve a new dependency base.",
  DEPENDENCY_LOCK: "Dependencies need a frozen package-lock.json or pnpm-lock.yaml at the approved base.",
  DEPENDENCY_LAYOUT: "Use a single supported npm or pnpm root with registry packages and a frozen lockfile.",
  DEPENDENCY_INSTALL: "Could not install packages from the approved frozen lockfile with scripts disabled. Check the package manager, lock and available packages.",
  DEPENDENCY_CACHE: "The read-only package tree is unavailable, writable or changed. Restore the approved packages before retrying.",
  DEPENDENCY_MISSING: "The program could not load a package or module. Check the approved dependencies and build output.",
  BUILD_FAILED: "The configured application build failed. Check the private build command and its dependencies.",
  BUILD_TIMEOUT: "The configured application build timed out.",
  BUILD_MISSING: "Application entry point is missing. Check the approved program path or configure a build in the private verifier policy.",
  BUILD_OUTPUT: "The configured build did not produce a safe, readable application entry point.",
};

export function observationError(code) {
  if (!Object.hasOwn(messages, code)) throw new Error("Unknown observation failure.");
  return Object.assign(new Error(messages[code]), { code });
}

export function observationReason(error) {
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : undefined;
}
