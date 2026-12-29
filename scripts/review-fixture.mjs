#!/usr/bin/env node
// Run with node --import tsx, only against a fresh temporary home and an already
// disposable wiki project. No Hub enrollment, host changes or archive access.
import { realpathSync, writeFileSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { access, issue, initialize } from "../src/memory/trust.ts";
import { coordinate } from "../src/memory/registry.ts";
const [op, home, ...args] = process.argv.slice(2);
const command = (file, name, params) => access(file, (ctx) => coordinate(ctx, name, params, randomUUID()));
const file = join(home, "routes.json");
function show(value) {
  console.log(JSON.stringify(value));
}
if (op === "setup") {
  const [project, host, session, modules, child] = args;
  if (!modules || !session || !host || !project) throw Error("setup HOME PROJECT HOST SESSION MODULES_CSV [CHILD]");
  const worktree = realpathSync(project);
  initialize(home, worktree, { features: ["coordination"] });
  const grant = {
    worktree,
    tree: "disposable",
    host,
    session,
    version: "pilot",
    expires: Date.now() + 3600000,
    sourceEpoch: "one",
  };
  const a = issue(home, {
    ...grant,
    actor: "producer",
    session: "producer",
    roles: ["publish", "assign", "coordinate"],
  }).profile;
  const b = issue(home, { ...grant, actor: "consumer", child, roles: ["coordinate", "wiki"] }).profile;
  command(a, "family", { family: "price", owner: "producer", suite: "check" });
  command(a, "stageEdition", { family: "price", edition: "c2", bytes: "cents" });
  command(a, "publish", {
    family: "price",
    edition: "c2",
    expected: 0,
    delta: { summary: "Initial", check: "Check units." },
  });
  command(a, "assign", { task: "invoice", owner: "consumer", modules: modules.split(","), expected: 0 });
  command(b, "depend", { task: "invoice", family: "price", property: "units", basis: "opened" });
  writeFileSync(file, JSON.stringify({ a, b }), { mode: 0o600, flag: "wx" });
  show({ UNICOMPLEX_REVIEW_BINDING: b });
} else {
  const { a, b } = JSON.parse(readFileSync(file, "utf8"));
  if (op === "ask") {
    const ordinal = Number(args[1] ?? 1);
    const edition = "c" + (2 + ordinal);
    command(a, "stageEdition", { family: "price", edition, bytes: "units " + edition });
    const result = command(a, "publish", {
      family: "price",
      edition,
      expected: ordinal,
      delta: {
        summary: "Changed units.",
        check: "Verify importer.",
        opening: args[0] ?? "Please check decimal units.",
      },
    });
    show(result.affected[0]);
  } else if (op === "ack") show(command(b, "reply", { request: args[0], message: "Seen." }));
  else if (op === "poll") show(command(b, "poll", {}));
  else if (op === "channel") show(command(a, "channel", { exchange: args[0] }));
  else throw Error("Expected setup, ask, ack, poll or channel");
}
