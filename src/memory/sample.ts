/** Refresh one owner-selected tracked input. No directory scan, shell or URL.
 * Return an observation of these bytes. Never turn a sample into a publication. */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { allow, hash, id, requireThat, transact } from "./authority.js";
import { path } from "./events.js";
import { registry } from "./registry.js";

export function sample(file: string, source: string, edition: string, key: string) {
  const { location, policyEpoch } = transact(file, "runner", (ctx) => {
    allow(ctx, "coordinate");
    const entry = ctx.policy.trackedSources[id.parse(source)];
    requireThat(entry, "UNAUTHORIZED");
    const location = join(ctx.grant.tree, path.parse(entry.path));
    requireThat(realpathSync(location) === location, "UNAVAILABLE");
    return { location, policyEpoch: ctx.epoch };
  });
  const fd = openSync(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let observed;
  try {
    const start = fstatSync(fd, { bigint: true });
    requireThat(start.isFile() && start.size <= 262144n, "LIMIT");
    observed = hash(readFileSync(fd));
    const end = fstatSync(fd, { bigint: true });
    requireThat(start.ctimeNs === end.ctimeNs && start.size === end.size, "RESYNC");
  } finally {
    closeSync(fd);
  }
  return registry(
    file,
    "observeSource",
    { source, edition, observed, policyEpoch, reason: "Approved tracked file changed." },
    key,
  );
}
