import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { check, decode, grant, initialize, loadProfile, revoke, uid, type Data } from "./core.js";
import { claimImporter, importPage, localHub, reconcile } from "./hub.js";
import { observe, witness } from "./launcher.js";
import { Broker, failure, wire } from "./service.js";

const [command, file, root, ...extra] = process.argv.slice(2);
const emit = (data: unknown) => process.stdout.write(JSON.stringify(data) + "\n");
const input = () => decode(readFileSync(0, "utf8"));
const live = (broker: Broker, op: string, params: Data = {}) => broker.call({
  schema: wire, op, params, requestId: uid(),
}, true);

async function main() {
  if (command === "init") return emit(initialize(file, root, extra[0] ? { workspace: extra[0], messenger: extra[1] } : {}));
  if (command === "grant") return emit(grant(file, root, input()));
  if (command === "revoke") return emit(revoke(file, root));
  check(file && existsSync(file), "UNAUTHENTICATED");
  const profile = loadProfile(file);
  if (command === "observe") {
    // This adapter is independent of the mandatory wiki hooks. No permission
    // decision, denial text or additionalContext is ever returned here.
    observe(profile, input());
    return;
  }
  const cwd = realpathSync(root ?? process.cwd());
  const broker = new Broker(profile, cwd);
  if (command === "channel" || command === "poll") {
    const { listen, pollSource } = await import("./notify.js");
    if (command === "channel") return listen(profile, cwd);
    for (;;) {
      const result = pollSource(profile, cwd, extra[0], extra[1]) as Data;
      if (!result.unchanged) emit(result);
      await pause(5000);
    }
  }
  if (command === "mcp") {
    const { serveMcp } = await import("./adapter.js");
    return serveMcp(broker);
  }
  if (command === "measure") return emit(witness(profile, cwd, input(), extra));
  if (command === "route") return emit(await reconcile(profile, cwd, await localHub(extra[0])));
  if (command === "import") {
    const [url, epoch, after] = extra;
    const lease = claimImporter(profile, cwd, epoch, Number(after));
    return emit(await importPage(profile, cwd, await localHub(url), lease));
  }
  if (command === "watch") {
    // Short polling is independent of the much slower source inspection.
    // Hand-offs to stdout are attempts, never recipient acknowledgments.
    for (;;) {
      const result = live(broker, "signals");
      for (const signal of result.items) emit(signal);
      await pause(250);
    }
  }
  check(command === "host" || command === "agent", "UNSUPPORTED");
  let negotiated = false;
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of reader) {
    try {
      if (!negotiated) check((decode(line) as Data).op === "capabilities", "UNSUPPORTED");
      const response = broker.handle(line, command === "host");
      if (!("error" in response)) negotiated = true;
      emit(response);
    } catch (error) { emit(failure(error)); }
  }
}

try { await main(); }
catch (error) {
  if (command !== "observe") {
    process.stderr.write(JSON.stringify(failure(error)) + "\n");
    process.exitCode = 1;
  } else process.stderr.write("Project history observer missed a callback.\n");
}
