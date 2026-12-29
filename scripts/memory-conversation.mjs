// Exercise both directions through independent host processes, without
// creating a history vault or starting a long-lived service.
import "tsx/esm";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { enableProject, projectLocation } from "../plugins/unicomplex-impact/project.mjs";

const { Desk, uuid } = await import("../src/memory/base.ts");
const { Registry } = await import("../src/memory/registry.ts");
const { Reviews } = await import("../src/memory/review.ts");
const temp = realpathSync(mkdtempSync(join(tmpdir(), "uc-reminders-")));
const root = join(temp, "fixture");
const script = join(import.meta.dirname, "memory-sidecar.mjs");
const clients = [];
process.env.UNICOMPLEX_STATE_DIR = join(temp, "state");
try {
  mkdirSync(root);
  enableProject(root, "http://127.0.0.1:1/");
  const rights = ["coordination", "registry"];
  const home = Desk.initialize(projectLocation(root), { features: rights });
  const d = new Desk(home);
  try {
    const registry = new Registry(d);
    const reviews = new Reviews(d);
    function bind(actor) {
      const sid = d.bind({
        actor,
        host: "cooperating",
        tree: "source",
        native: uuid(),
        worktree: root,
        environment: "local",
        adapter: "demo",
        toolVersion: "1",
        expires: Date.now() + 60000,
      });
      const host = d.issue(sid, "host", rights);
      const profile = join(temp, actor + ".json");
      writeFileSync(profile, JSON.stringify({ home, token: host }), { mode: 0o600, flag: "wx" });
      const proc = spawn(process.execPath, [script, "listen", profile], {
        cwd: root,
        stdio: ["ignore", "pipe", "inherit"],
      });
      clients.push(proc);
      const stream = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
      return {
        issue: (role) => d.issue(sid, role, rights),
        async ping() {
          const timeout = setTimeout(() => proc.kill(), 7000);
          try {
            const event = await stream.next();
            assert.ok(!event.done, "Missing host interruption");
            return JSON.parse(event.value);
          } finally {
            clearTimeout(timeout);
          }
        },
        review(op, ...args) {
          const input = JSON.stringify({ schema: "uc.review/1", op, requestId: uuid(), args }) + "\n";
          const result = JSON.parse(
            execFileSync(process.execPath, [script, "review", profile], { cwd: root, input, encoding: "utf8" }),
          );
          assert.ok(!result.error, result.error);
          return result;
        },
      };
    }
    const producer = bind("producer"),
      consumer = bind("consumer");
    const A = producer.issue("publisher"),
      C = producer.issue("coordinator");
    reviews.assign(C, uuid(), { task: "invoice", modules: ["billing"], owner: "consumer", channel: "prob:invoice" });
    registry.create(A, uuid(), { family: "currency", suite: "units" });
    const publish = (name, serial, definition) => {
      registry.stageEdition(A, uuid(), {
        edition: name,
        family: "currency",
        format: 1,
        media: "text/plain",
        content: definition,
        semantics: definition,
        tests: ["check units"],
      });
      return registry.publish(A, uuid(), {
        publication: "publication-" + name,
        edition: name,
        expectedSerial: serial,
        reason: definition,
        property: "unit",
        family: "currency",
        modules: ["pricing"],
      });
    };
    publish("c2", 0, "integer cents");
    consumer.review("reference", {
      task: "invoice",
      family: "currency",
      edition: "c2",
      property: "unknown",
      kind: "opened",
    });
    const update = publish("c3", 1, "decimal units");
    const target = update.targets[0];
    assert.equal(target.level, "possible");
    const first = await consumer.ping();
    assert.equal(first.request, target.request);
    consumer.review("received", first.id);
    assert.equal(reviews.channel(A, first.exchange).messages[0].ack, null);
    reviews.open(A, uuid(), first.exchange, "Does this affect the importer?");
    const reply = consumer.review("reply", {
      request: first.request,
      body: "Can we keep c2 through Friday?",
      ask: true,
      disposition: "propose",
    });
    const second = await producer.ping();
    assert.equal(second.request, reply.message);
    assert.equal(second.exchange, first.exchange);
    producer.review("reply", { request: second.request, body: "Yes, c2 stays available through Friday." });
    const channel = consumer.review("channel", second.exchange);
    assert.equal(channel.messages.length, 4);
    const requests = channel.messages.filter((m) => m.id === m.request);
    assert.ok(requests.every((m) => m.ack) && requests.length === 2);
    assert.ok(channel.pings.every((p) => p.dispatched !== null));
    console.log(
      JSON.stringify({
        dependency: target.level,
        channel: channel.channel,
        requests: requests.length,
        receivedByBoth: true,
        outreachMs: channel.outreachMs,
        agreed: channel.exchange.decision,
        history: "disabled",
      }),
    );
  } finally {
    d.close();
  }
} finally {
  await Promise.all(
    clients.map(async (client) => {
      if (client.exitCode !== null || client.signalCode !== null) return;
      const closed = once(client, "close");
      client.kill();
      await closed;
    }),
  );
  rmSync(temp, { recursive: true, force: true });
}
