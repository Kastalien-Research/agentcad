// Small client shared by the optional launcher and wiki adapter. Only an
// explicitly supplied private binding can select a local broker.
import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function credential(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) throw new Error("UNAUTHENTICATED");
  return JSON.parse(readFileSync(file, "utf8"));
}
export async function call(binding, op, params = {}, requestId = randomUUID(), onPing) {
  const { token, socket } = typeof binding === "string" ? credential(binding) : binding;
  return new Promise((resolve, reject) => {
    let text = "";
    let ready = false;
    const client = connect(socket);
    client.setEncoding("utf8");
    client.setTimeout(5000, () => client.destroy(new Error("UNAVAILABLE")));
    client.on("error", reject);
    client.on("connect", () =>
      client.write(JSON.stringify({ schema: "uc.memory/1", token, requestId, op, params }) + "\n"),
    );
    client.on("data", (chunk) => {
      text += chunk;
      if (text.length > 16 * 1024 * 1024) return client.destroy(new Error("LIMIT"));
      while (text.includes("\n")) {
        const split = text.indexOf("\n");
        try {
          const message = JSON.parse(text.slice(0, split));
          text = text.slice(split + 1);
          if (message.requestId !== requestId || message.schema !== "uc.memory/1") throw new Error("INVALID");
          if (message.error) {
            const error = new Error(message.stopReason ?? message.error);
            error.code = message.error;
            if (message.stopReason) error.stopReason = message.stopReason;
            throw error;
          }
          ready = true;
          if (onPing) {
            client.setTimeout(0);
            onPing(message);
          } else {
            client.end();
            resolve(message);
          }
        } catch (e) {
          client.destroy(e);
        }
      }
    });
    client.on("close", () => {
      if (onPing || !ready) reject(new Error("UNAVAILABLE"));
    });
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // No errors, paths, or credentials from this subprocess are passed into the
  // denial shown to the host.
  try {
    const params = JSON.parse(readFileSync(0, "utf8"));
    const result = await call(process.env.UNICOMPLEX_INBOX, "pending", params);
    if (!Array.isArray(result.items)) throw new Error("UNAVAILABLE");
    console.log(JSON.stringify(result.items));
  } catch {
    process.exitCode = 1;
  }
}
