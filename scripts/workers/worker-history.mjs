// The trusted host picks the project, actor and worker. Guest frames have
// no authority over those fields and are never interpreted as instructions.
import { createHash } from "node:crypto";
import { z } from "zod";
import { projectLocation } from "../../plugins/unicomplex-impact/project.mjs";
import { cursor, expectSource, lineSink, mark, openLog, streamKey } from "../../plugins/unicomplex-impact/history/store.mjs";

const frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event_bytes"), session: z.string().uuid(), offset: z.number().int().nonnegative(),
    data: z.string().min(1).max(350000) }).strict(),
  z.object({ type: z.literal("event_end"), session: z.string().uuid(), bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);

export function workerHistory(worker) {
  const project = projectLocation(worker.cwd);
  if (!project.id || project.id !== worker.teamRunId || !worker.agentId) throw new Error("Missing worker enrollment.");
  const db = openLog(project, { initialize: true });
  if (db?.prepare("SELECT workspace_id FROM project WHERE id=1").get()?.workspace_id !== worker.workspaceId) {
    db?.close();
    throw new Error("Worker workspace mismatch.");
  }
  const hash = createHash("sha256");
  let stream, sink, received = 0, complete = false;
  return {
    bind() {
      if (!worker.started || !worker.session) throw new Error("Missing worker startup.");
      if (stream) return;
      stream = streamKey(worker.client, worker.session, "worker-" + worker.id);
      expectSource(db, { stream, host: worker.client, session: worker.session, worker: worker.id, actor: worker.agentId });
      mark(db, stream, "receiving");
      // Replays on resume must match the existing prefix, even following a
      // supervisor crash between two chunks of the same record.
      sink = lineSink(db, stream);
    },
    accept(message) {
      const checked = frame.safeParse(message);
      if (!checked.success || !stream || complete || checked.data.session !== worker.session) {
        throw new Error("Unexpected worker event frame.");
      }
      const part = checked.data;
      if (part.type === "event_bytes") {
        const chunk = Buffer.from(part.data, "base64");
        if (part.offset !== received || chunk.toString("base64") !== part.data) throw new Error("Invalid worker event offset or encoding.");
        hash.update(chunk);
        received += chunk.length;
        sink.push(chunk);
        return;
      }
      if (part.bytes !== received || part.sha256 !== hash.digest("hex") || sink.partial ||
          cursor(db, stream).end !== received) throw new Error("Incomplete worker event stream.");
      mark(db, stream, "saved", received);
      complete = true;
    },
    requireComplete() {
      if (!complete) throw new Error("Missing worker event receipt.");
    },
    close() {
      try {
        if (stream && !complete) mark(db, stream, "interrupted", received);
      } finally { db.close(); }
    },
  };
}
