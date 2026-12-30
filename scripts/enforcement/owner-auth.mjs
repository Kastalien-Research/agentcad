import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

// No exported approval token, stored password or caller-provided auth result.
// Authenticate on the owner's machine for this specific action only.
export function authenticateOwner(reason) {
  const { username, homedir } = userInfo();
  if (process.platform !== "darwin" || !process.getuid() || process.env.SV_PROFILE ||
      username.startsWith("sandvault-") || !process.stdin.isTTY || !process.stdout.isTTY ||
      typeof reason !== "string" || /[\x00-\x1f]/.test(reason)) throw new Error("Owner terminal required.");
  execFileSync("/usr/bin/swift", ["-e", `
    import LocalAuthentication
    import Foundation
    let ctx = LAContext()
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: CommandLine.arguments.last!) {
      ok, _ in exit(ok ? 0 : 1)
    }
    dispatchMain()
  `, "--", reason], { cwd: "/", timeout: 120000, stdio: "inherit",
    env: { HOME: homedir, USER: username, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
}
