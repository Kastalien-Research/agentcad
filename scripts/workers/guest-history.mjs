// Runs only in the guest. Read the native file tied to the startup hook
// and this exact worker checkout. Neither side sends a filesystem path.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { blocks, metadata, nativeLogs, withFile } from "../../plugins/unicomplex-impact/history/native.mjs";

export function guestHistory(client, cwd, session, send, output = process.stdout) {
  const hash = createHash("sha256");
  let position = 0, source, active, failed;
  async function pump() {
    if (!source) {
      const files = [...nativeLogs(client)].filter(f => f.session === session && !f.child);
      if (files.length > 1) throw new Error("Ambiguous worker event stream.");
      if (!files.length) return;
      const header = metadata(files[0]);
      if (!header?.cwd) return; // Startup can precede the first complete line.
      if (realpathSync(header.cwd) !== realpathSync(cwd)) throw new Error("Worker event source mismatch.");
      source = files[0];
    }
    for (;;) {
      const sent = withFile(source, (fd, stat) => {
        if (stat.size < position) throw new Error("Worker event source truncated.");
        for (const chunk of blocks(fd, position, stat.size)) {
          const offset = position;
          hash.update(chunk);
          position += chunk.length;
          if (!send({ type: "event_bytes", session, offset, data: chunk.toString("base64") })) return false;
        }
        return true;
      });
      if (sent) return;
      await once(output, "drain");
    }
  }
  function flush() {
    active ??= pump().catch(() => { failed = true; }).finally(() => { active = undefined; });
    return active;
  }
  const timer = setInterval(flush, 1000);
  return async () => {
    clearInterval(timer);
    await active;
    await flush();
    if (!position || failed) throw new Error("Could not reconcile the managed worker's native history.");
    send({ type: "event_end", session, bytes: position, sha256: hash.digest("hex") });
  };
}
