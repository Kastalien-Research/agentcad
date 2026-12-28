#!/usr/bin/env node
// Disposable native-client helper. The project must already have a test
// enrollment. The host assigns the native session before calling bind.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { initAuthority, issue } from "../src/memory/authority.ts";
import { command } from "../src/memory/control.ts";

const [op, home, ...args] = process.argv.slice(2);
const config = join(home, "fixture.json");
const state = () => JSON.parse(readFileSync(config, "utf8"));
const save = (value) => writeFileSync(config, JSON.stringify(value), { mode: 0o600 });
const roots = [tmpdir(), "/tmp"].map((r) => realpathSync(r) + sep);
function temporary(dir) {
  if (!roots.some((r) => realpathSync(dir).startsWith(r))) throw Error("Use an isolated temporary root");
}
function permit(home, tree, actor, host, nativeSession, child = "parent") {
  return issue(home, {
    actor,
    host,
    nativeSession,
    child,
    tree,
    sourceEpoch: "live1",
    snapshot: "fixture-tree",
    environment: "fixture",
    validator: "test1",
    toolVersion: "service1",
    destination: "client",
    roles: actor === "producer" ? ["manage", "publish", "coordinate"] : ["coordinate", "deliver"],
    audiences: ["owner"],
    publisherFamilies: ["units"],
    expires: Date.now() + 3600000,
  }).token;
}
if (op === "bind") {
  const [tree, host, session, module, child] = args;
  temporary(tree);
  const p = projectLocation(tree);
  if (!p.id || !p.file || !existsSync(p.file)) throw Error("An enrolled disposable project is required");
  temporary(p.state);
  if (!existsSync(config)) {
    initAuthority(
      home,
      tree,
      { enabled: ["coordination"], intervalMs: 30000, windowMs: 120000, retentionMs: 3600000, quotaBytes: 65536 },
      p,
    );
    const a = permit(home, tree, "producer", "cooperator", "publisher");
    const b = permit(home, tree, "recipient", host, session, child);
    command(home, a, "assign", {
      task: "dependent",
      owner: "recipient",
      modules: [module],
      expected: 0,
      lease: Date.now() + 3600000,
    });
    command(home, b, "reference", { task: "dependent", family: "units", property: "amount", basis: "opened" });
    save({ a, b, serial: 0 });
  } else permit(home, tree, "recipient", host, session, child);
  console.log(JSON.stringify({ bound: true, module }));
} else {
  temporary(home);
  const f = state();
  if (op === "post") {
    const { edition } = command(home, f.a, "stageEdition", {
      family: "units",
      base64: Buffer.from("revision " + (f.serial + 1)).toString("base64"),
      dependencies: [],
      suite: "units",
      media: "text/plain",
    });
    const result = command(home, f.a, "publish", {
      edition,
      expected: f.serial,
      reason: "Units changed",
      contact: args[0] || "Check the revised unit of measure.",
    });
    const exchange = result.stakeholders[0].exchange;
    const {
      messages: [{ id }],
    } = command(home, f.b, "channel", { exchange });
    save({ ...f, serial: result.serial, exchange, id });
    console.log(JSON.stringify({ exchange, id }));
  } else if (op === "ack") {
    console.log(
      JSON.stringify(
        command(home, f.b, "reply", { exchange: args[0] || f.exchange, reply: args[1] || f.id, message: "Seen" }),
      ),
    );
  } else if (op === "read") {
    console.log(JSON.stringify(command(home, f.a, "channel", { exchange: args[0] || f.exchange })));
  } else
    throw Error(
      "Expected bind <home> <tree> <host> <session> <module> [child], post <home> [message], ack <home> [exchange id], or read <home>.",
    );
}
