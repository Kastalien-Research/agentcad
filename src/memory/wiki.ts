import { access, attach, check, commit, tag } from "./trust.js";

type Pending = { module: string; position: number; author: string; task: string; request: string; message: string };

/** No archive or ranker on the hold path. Only the authenticated operational mailbox. */
export function reviewReader(
  profile: string,
  project: { worktree: string },
  input: { session_id?: string; agent_id?: string }
) {
  const identity = (read?: string[]) =>
    access(profile, (ctx) => {
      const { grant, db } = ctx;
      ctx.require("wiki");
      check(
        ctx.policy.features.includes("coordination") &&
          grant.worktree === project.worktree &&
          grant.session === input.session_id &&
          (grant.child ?? "") === (input.agent_id ?? ""),
        "FENCED"
      );
      const context = tag(
        ctx.secret,
        "wiki",
        ctx.project,
        grant.worktree,
        grant.actor,
        grant.host,
        grant.session,
        grant.child
      );
      if (!read) return { context, pending: [] };
      const registry = attach(ctx, "r", "registry");
      const pending = commit(ctx, [registry], () => {
        check(!registry.fresh, "FENCED");
        const rows = db.all<{
          modules: string;
          position: number;
          author: string;
          task: string;
          request: string;
          message: string;
        }>(
          "SELECT q.modules,q.position,p.author,q.task,q.id AS request,q.body AS message FROM r.requests q " +
            "JOIN r.posts p ON p.request=q.id AND p.kind IN ('notice','question') " +
            "JOIN r.tasks t ON t.task=q.task AND t.generation=q.generation " +
            "WHERE q.recipient=? AND q.acked IS NULL AND q.retired=0 AND (t.lease IS NULL OR t.lease>?) ORDER BY q.position",
          grant.actor,
          ctx.now()
        );
        const result: Pending[] = [];
        for (const { modules, ...row } of rows) {
          for (const name of JSON.parse(modules) as string[])
            if (read.includes(name)) result.push({ module: name, ...row });
        }
        return result;
      });
      return { context, pending };
    });
  return { context: identity().context, read: (modules: string[]) => identity(modules).pending };
}
