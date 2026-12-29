#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { enroll, issue, revoke, setFeatures } from "./authority.mjs";
import { listen } from "./broker.mjs";
import { memory } from "./service.mjs";
import { recover } from "./recovery.mjs";
import { call } from "../plugins/unicomplex-impact/memory-client.mjs";
import { decode, Fault } from "./primitives.mjs";

const [command, path, arg, key] = process.argv.slice(2);
const input = () => decode(readFileSync(0, "utf8") || "{}");
try {
  switch (command) {
    case "enroll":
      enroll(path, arg, input());
      break;
    case "issue":
      console.log(issue(path, input(), arg).lease);
      break;
    case "revoke":
      revoke(path, arg);
      break;
    case "features":
      console.log(JSON.stringify(setFeatures(path, input())));
      break;
    case "recover":
      console.log(JSON.stringify(recover(path, input())));
      break;
    case "serve": {
      const close = await listen(path, { archive: memory() });
      const stop = () => {
        close().then(() => process.exit(0));
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      console.log("ready");
      break;
    }
    case "watch":
      await call(path, "watch", {}, undefined, (event) => {
        // A successful local write is a transport receipt only. Never call
        // acknowledge on behalf of the person or agent reading the stream.
        process.stdout.write(JSON.stringify(event) + "\n", (error) => {
          if (error) return;
          for (const { ping } of event.items) {
            call(path, "confirmPing", { ping }, "delivered-" + ping).catch(() =>
              console.error("Ping delivery remains unconfirmed."),
            );
          }
        });
      });
      break;
    case "call":
      console.log(JSON.stringify(await call(path, arg, input(), key)));
      break;
    default:
      throw new Fault("Expected enroll, issue, revoke, features, recover, serve, watch or call.");
  }
} catch (e) {
  console.error(e instanceof Fault || /^[A-Z_]+$/.test(e.message) ? e.message : "UNAVAILABLE");
  process.exitCode = 1;
}
