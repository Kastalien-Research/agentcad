#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { configure, decode, initialize, issue, reason, revoke, uid } from "./trust.js";
import { call } from "./protocol.js";
import { observeHook } from "./host.js";
import { importJournal, relay } from "./relay.js";
import { serve } from "./server.js";

async function main() {
  const [op, path, option] = process.argv.slice(2);
  const input = () => decode(readFileSync(0, "utf8"));
  switch (op) {
    case "init":
      return initialize(path, option, input());
    case "issue":
      return issue(path, input());
    case "configure":
      configure(path, input());
      return { updated: true };
    case "revoke":
      revoke(path, option);
      return { revoked: true };
    case "call":
      return call(path, input());
    case "observe":
      return observeHook(path, input(), option ?? uid());
    case "relay":
      return relay(path);
    case "import":
      return importJournal(path, input());
    case "serve":
      await serve(path);
      return;
    default:
      throw new SyntaxError("Expected init, issue, configure, revoke, call, observe, relay, import or serve");
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await main();
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({ error: reason(error) }));
    process.exitCode = 1;
  }
}
