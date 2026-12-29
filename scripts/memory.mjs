#!/usr/bin/env node
// Local stdio launcher. Never put a bearer secret on argv or in a project.
import { createInterface } from "node:readline";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectLocation } from "../plugins/unicomplex-impact/project.mjs";
import { connectHub } from "../plugins/unicomplex-impact/hub.mjs";
import { openWiki } from "../plugins/unicomplex-impact/wiki.mjs";

const source = process.env.UC_MEMORY_SOURCE === "1" || !existsSync(new URL("../dist/memory/broker.js", import.meta.url));
if (source) (await import("tsx/esm/api")).register();
const load = name => import(source ? "../src/memory/" + name + ".ts" : "../dist/memory/" + name + ".js");
const { Authority, Owner, fileName } = await load("authority");
const { decode, errorCode, id, requireThat, random, hash, object } = await load("kernel");
const { createVault, grantPublication, rebuild, usingVault } = await load("vault");
const { capture, release, withdraw } = await load("intake");
const { assign, linkWork, tick, reconcileSource } = await load("contacts");
const { poll, track } = await load("watch");
const { bindHub, relay, beginImport, importPage } = await load("hub");
const { family } = await load("registry");
const { setCatalog } = await load("beliefs");
const { observe } = await load("observer");
const { offer, witness, investigate } = await load("controller");
const { invoke, protocol } = await load("broker");
const [op, path, ...args] = process.argv.slice(2);
const print = value => process.stdout.write(JSON.stringify(value) + "\n");
const stdin = () => decode(readFileSync(0, "utf8"));
const enrollment = cwd => projectLocation(cwd);

function owner(a, input) {
  switch (op) {
    case "bind-hub": return bindHub(a, input);
    case "track": return track(a, input);
    case "poll": return poll(a);
    case "reconcile": return reconcileSource(a, input.source, input.producer, input.history, input.head);
    case "family": return family(a, input);
    case "status": return usingVault(a, input.alias, v => {
      const stats = a.db.one("SELECT count(*) events, coalesce(sum(bytes),0) bytes, min(expires) expires FROM v.events");
      return { ...stats, generation: v.meta.generation, quota: v.config.quota,
        nearLimit: stats.bytes >= v.config.quota * 0.8,
        streams: a.db.all("SELECT provenance, count(*) n FROM v.streams GROUP BY provenance"),
        receipts: a.db.all("SELECT status, count(*) n FROM v.receipt GROUP BY status") };
    });
    case "catalog": return setCatalog(a, input.version, input.tools);
    case "activate": return a.configure(input.features);
    case "vault": return createVault(a, input.alias, input.owner ?? null, input.policy);
    case "approve": return grantPublication(a, input.from, input.to, input.kinds, input.expires);
    case "release": return release(a, input.from, input.to, input.ref);
    case "withdraw": return withdraw(a, input.alias, input.ref);
    case "rebuild": return rebuild(a, input.alias, input.rotate === true);
    case "issue": {
      const token = a.issue(input);
      const ticket = join(a.root, id(args[0]) + ".json");
      writeFileSync(ticket, JSON.stringify({ root: a.root, uid: a.control().uid, token }), { mode: 0o600, flag: "wx" });
      return { ticket, revoke: hash(token) };
    }
    case "revoke": return a.revoke(input.digest);
    case "assign": return assign(a, input);
    case "dependency": return a.db.transaction(() => linkWork(a, input));
    case "connect-wiki": {
      a.require("contacts");
      const project = enrollment(input.trees[0]);
      requireThat(project.id && project.file && !project.previous && existsSync(project.file) && project.id === a.control().project);
      const trees = input.trees.map(p => {
        const location = enrollment(p);
        requireThat(location.id === project.id && location.root === project.root && location.file === project.file);
        return location.worktree;
      });
      writeFileSync(project.file + ".contacts.json", JSON.stringify({ version: 1, enrollment: project.id,
        root: project.root, trees, authority: a.control().uid, file: join(a.root, fileName) }), { flag: "wx", mode: 0o600 });
      return { connected: true };
    }
    default: throw Error("unknown command");
  }
}

function connect() {
  const stat = lstatSync(path);
  requireThat(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), "UNAUTHENTICATED");
  const ticket = decode(readFileSync(path, "utf8"));
  const a = new Authority(ticket.root);
  requireThat(a.control().uid === ticket.uid, "UNAUTHENTICATED");
  const project = enrollment(process.cwd());
  const s = a.session(ticket.token, project.worktree);
  const configured = existsSync(join(project.root, ".claude/decision-wiki.json"))
    || existsSync(join(project.worktree, ".claude/decision-wiki.json"));
  return { a, s, configured };
}

async function run() {
  if (op === "init") {
    const p = stdin();
    return print({ authority: Owner.initialize(path, p.project, p.features, p.intervalMs, p.windowMs) });
  }
  if (op === "relay" || op === "import-page") {
    const endpoint = new URL(args[0]);
    requireThat(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.pathname === "/mcp/modern");
    const { hub } = connectHub(endpoint.href);
    if (op === "relay") {
      const a = new Owner(path);
      try { return print(await relay(a, hub)); } finally { a.close(); }
    }
    const { a, s } = connect();
    try { return print(await importPage(s, stdin(), hub)); } finally { a.close(); }
  }
  if (op === "begin-import") {
    const { a, s } = connect();
    try { return print(beginImport(s, stdin())); } finally { a.close(); }
  }
  if (op === "watch") {
    const a = new Owner(path);
    // One trusted cooperating host reads this stream and routes by target.
    const pump = () => tick(a, ping => { print(ping); return "dispatched"; });
    const scan = () => {
      for (const result of poll(a)) {
        if (result.status !== "same_sample") print({ check: result });
      }
    };
    scan();
    pump();
    setInterval(pump, 100);
    setInterval(scan, 30000);
    return;
  }
  if (!["capture", "observe", "call", "stdio", "mcp", "code", "offer", "witness", "investigate"].includes(op)) {
    const a = new Owner(path);
    try { print(owner(a, stdin()) ?? { ok: true }); } finally { a.close(); }
    return;
  }
  const { a, s, configured } = connect();
  const call = input => invoke(s, input, configured);
  if (op === "mcp" || op === "code") {
    const { connectMemory } = await load("adapter");
    const port = connectMemory(s, configured);
    if (op === "code") {
      const { createMcpServer } = await import(source ? "../src/server-factory.ts" : "../dist/server-factory.js");
      const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
      const server = await createMcpServer({ memory: port });
      return server.connect(new StdioServerTransport());
    }
    const { serve } = await import("./memory-mcp.mjs");
    return serve(port, s.principal.task);
  }
  try {
    if (op === "offer") {
      const p = object(stdin(), "epoch selection");
      return print(offer(s, p.epoch, p.selection, configured));
    }
    if (op === "witness") return print(witness(s, stdin(), configured));
    if (op === "investigate") return print(investigate(s, stdin()));
    if (op === "capture" || op === "observe") {
      requireThat(["host", "executor", "verifier"].includes(s.principal.role), "UNAUTHENTICATED");
      const wiki = configured ? openWiki(s.cwd) : null;
      const mapper = wiki ? rel => wiki.map(rel) : undefined;
      const input = stdin();
      if (op === "observe") {
        input.targets = wiki?.paths(input) ?? [];
        observe(s, args[0], input, mapper);
        return;
      }
      object(input, "events");
      print({ receipts: capture(s, input.events, mapper) });
      return;
    }
    let ready = false;
    function dispatch(input) {
      if (!ready) {
        requireThat(input.op === "capabilities", "UNSUPPORTED");
        const result = call(input);
        ready = true;
        return result;
      }
      return call(input);
    }
    if (op === "call") {
      dispatch({ schema: protocol, requestId: random(), op: "capabilities", params: { major: 1 } });
      return print(dispatch(stdin()));
    }
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      try { print(dispatch(decode(line))); }
      catch (error) { print({ error: errorCode(error) }); }
    }
  } finally { a.close(); }
}
try { await run(); }
catch (error) {
  if (op === "observe") process.stderr.write("Unicomplex observation unavailable. Coverage may be incomplete.\n");
  else { print({ error: errorCode(error) }); process.exitCode = 1; }
}
