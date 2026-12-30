// The PR #50 supervisor owns at most one verifier child, started on the
// first review. A running operator terminal can also own it. Do not
// launch a substitute for a live but unhealthy or mismatched verifier.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ask } from "../../plugins/unicomplex-impact/verifier.mjs";
import { authority } from "./key.mjs";

export function managedService(project) {
  let owned, boot, closing = false;
  async function confirm(pin) {
    const challenge = randomUUID();
    const { record } = await ask(pin, { method: "binding", challenge });
    if (record.challenge !== challenge || record.workspaceId !== project.workspaceId ||
        record.teamRunId !== project.teamRunId || record.hub !== project.url ||
        record.supervisor !== project.agentId || record.sourceId !== project.sourceArgs?.[2] ||
        !project.authorize()) throw new Error("Verifier is bound to a different supervisor, source or workspace.");
    return pin;
  }
  async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit").catch(() => {});
    if (child.connected) child.disconnect();
    else child.kill("SIGTERM");
    await Promise.race([exit, delay(4000, null, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  async function start() {
    const pin = authority(project.cwd);
    if (closing || !pin.managed || !project.managed || !project.authorize()) {
      throw new Error("A verified managed supervisor is required.");
    }
    try { return await confirm(pin); }
    catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    }
    if (owned) await stop(owned);
    if (closing) throw new Error("Supervisor stopped.");
    const { username: USER, homedir: HOME } = userInfo();
    const child = fork(join(import.meta.dirname, "verifier.mjs"), ["serve", dirname(pin.socket)], {
      cwd: dirname(pin.socket), execArgv: ["--disable-sigusr1"], stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { USER, HOME, PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", GOMAXPROCS: "1" },
    });
    owned = child;
    child.once("exit", () => { if (owned === child) owned = undefined; });
    try {
      await new Promise((resolve, reject) => {
        const failed = () => reject(new Error("The managed verifier failed to start."));
        const timer = setTimeout(failed, 45000);
        const ready = m => m?.ready === pin.publicFile ? resolve() : failed();
        child.once("message", ready);
        child.once("error", failed);
        child.once("exit", failed);
        child.once("close", () => clearTimeout(timer));
        child.once("message", () => clearTimeout(timer));
      });
      if (closing) throw new Error("Supervisor stopped.");
      return await confirm(pin);
    } catch (error) {
      await stop(child);
      throw error;
    }
  }
  return {
    ready: () => boot ??= start().finally(() => { boot = undefined; }),
    async close() {
      closing = true;
      await stop(owned);
      await boot?.catch(() => {});
    },
  };
}
