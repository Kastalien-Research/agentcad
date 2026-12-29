import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { pathToFileURL } from "node:url";

// Profiles are deliberately outside project checkouts and never passed through a model.
export function connect(profile, cwd) {
  const stat = lstatSync(profile);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) throw new Error("FENCED");
  const config = JSON.parse(readFileSync(profile, "utf8"));
  if (config.schema !== "uc.memory/1" || config.tree !== realpathSync(cwd)) throw new Error("FENCED");
  return async (op, params = {}, { requestId = randomUUID(), audience = "private" } = {}) => {
    const request = { schema: config.schema, requestId, op, params, audience };
    return await new Promise((resolve, reject) => {
      const client = createConnection({ path: config.socket });
      let payload = "";
      const unavailable = () => { client.destroy(); reject(new Error("UNAVAILABLE")); };
      client.setTimeout(2500, unavailable);
      client.on("error", unavailable);
      client.on("connect", () => client.write(JSON.stringify({ request, cwd: config.tree, token: config.token }) + "\n"));
      client.setEncoding("utf8");
      client.on("data", chunk => {
        payload += chunk;
        if (payload.length > 12 * 1024 * 1024) return unavailable();
        if (!payload.endsWith("\n")) return;
        client.end();
        try {
          const result = JSON.parse(payload);
          if (result.error) return reject(new Error(result.error));
          if (result.schema !== request.schema || result.requestId !== requestId) return unavailable();
          resolve(result);
        } catch { unavailable(); }
      });
      client.on("end", () => { if (!payload.endsWith("\n")) unavailable(); });
    });
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const request = JSON.parse(readFileSync(0, "utf8"));
    const result = await connect(process.env.UNICOMPLEX_COORDINATION, request.cwd)("pending", request.params);
    console.log(JSON.stringify(result.items));
  } catch { process.exitCode = 1; }
}
