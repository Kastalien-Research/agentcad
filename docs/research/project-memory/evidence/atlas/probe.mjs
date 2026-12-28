// Atlas. Run in a disposable, writable directory with Node 26 and built-in SQLite.
// Synthetic inputs only. No external dependencies, network, credentials or client I/O.
import assert from 'node:assert/strict';
import { DatabaseSync, constants as auth } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const dbAt = (path = ':memory:') => new DatabaseSync(path);
const ddl = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS event(id TEXT UNIQUE, body TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS ft USING fts5(body);
CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS deny(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS high(origin TEXT PRIMARY KEY, n INTEGER NOT NULL);
`;
// Each ID consists of a writer incarnation and a 1-based sequence.
// Fixture "digest" is an exact comparison string to avoid making hash assumptions.
function append(db, [id, body, retract], stage) {
  const [origin] = id.split('/');
  const digest = JSON.stringify([body, retract]);
  db.exec('BEGIN IMMEDIATE');
  try {
    const seen = db.prepare('SELECT digest FROM seen WHERE id=?').get(id);
    if (seen) {
      if (seen.digest !== digest) throw Error('conflicting retry');
      db.exec('COMMIT');
      return 'replayed';
    }
    db.prepare('INSERT INTO seen VALUES(?,?)').run(id, digest);
    if (retract) {
      db.prepare('INSERT OR IGNORE INTO deny VALUES(?)').run(retract);
      db.prepare('DELETE FROM ft WHERE rowid IN (SELECT rowid FROM event WHERE id=?)').run(retract);
      db.prepare('DELETE FROM event WHERE id=?').run(retract);
    } else if (!db.prepare('SELECT 1 FROM deny WHERE id=?').get(id)) {
      const key = db.prepare('INSERT INTO event VALUES(?,?)').run(id, body).lastInsertRowid;
      db.prepare('INSERT INTO ft(rowid,body) VALUES(?,?)').run(key, body);
    }
    db.prepare('INSERT INTO outbox VALUES(?)').run(id); // Local mock of pending publication.
    db.prepare('INSERT OR IGNORE INTO high VALUES(?,0)').run(origin);
    let n = db.prepare('SELECT n FROM high WHERE origin=?').get(origin).n;
    while (db.prepare('SELECT 1 FROM seen WHERE id=?').get(origin + '/' + (n + 1))) n++;
    db.prepare('UPDATE high SET n=? WHERE origin=?').run(n, origin);
    if (stage === 'before') process.kill(process.pid, 'SIGKILL');
    db.exec('COMMIT');
    if (stage === 'after') process.kill(process.pid, 'SIGKILL');
    return 'inserted';
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
const marker = ['red/1', 'first'];
if (process.argv[2] === '--child') {
  const db = dbAt(process.argv[3]);
  db.exec(ddl);
  append(db, marker, process.argv[4]);
  throw Error('child should have terminated');
}
const result = { node: process.version, sqlite: dbAt().prepare('SELECT sqlite_version() v').get().v };
const dir = mkdtempSync(resolve('./atlas-temporary-'));
try {
  result.crash = {};
  for (const stage of ['before', 'after']) {
    const file = join(dir, stage + '.sqlite');
    const child = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), '--child', file, stage]);
    assert.equal(child.signal, 'SIGKILL', String(child.stderr));
    const db = dbAt(file);
    const counts = () => ['seen', 'event', 'ft', 'outbox', 'high'].map(t => db.prepare('SELECT COUNT(*) n FROM ' + t).get().n);
    const observed = counts();
    assert.deepEqual(observed, Array(5).fill(stage === 'before' ? 0 : 1));
    const retry = append(db, marker);
    assert.deepEqual(counts(), Array(5).fill(1));
    assert.equal(db.prepare("SELECT count(*) n FROM ft WHERE ft MATCH 'first'").get().n, 1);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.close();
    result.crash[stage] = { observed, retry };
  }
  function* permutations(a) {
    if (!a.length) yield [];
    for (let i = 0; i < a.length; i++) {
      for (const remaining of permutations(a.filter((_, k) => k !== i))) yield [a[i], ...remaining];
    }
  }
  const seed = [marker, ['red/2', 'retired'], ['red/3', 'retry'], ['blue/1', 'observe'], ['blue/2', '', 'red/2']];
  const tested = { orders: 0, gaps: 0, replays: 0, conflicts: 0, tombstoneFirst: 0 };
  for (const order of permutations(seed)) {
    const db = dbAt();
    db.exec(ddl);
    const delivered = new Set();
    if (order.indexOf(seed[4]) < order.indexOf(seed[1])) tested.tombstoneFirst++;
    for (const item of order) {
      append(db, item);
      delivered.add(item[0]);
      const [writer, seq] = item[0].split('/');
      let expect = 0;
      while (delivered.has(writer + '/' + (expect + 1))) expect++;
      if (Number(seq) > expect) tested.gaps++;
      assert.equal(db.prepare('SELECT n FROM high WHERE origin=?').get(writer).n, expect);
      assert.equal(append(db, item), 'replayed');
      tested.replays++;
      if (delivered.has('blue/2')) assert.equal(db.prepare("SELECT count(*) n FROM ft WHERE ft MATCH 'retired'").get().n, 0);
    }
    assert.throws(() => append(db, ['red/3', 'different']), /conflicting retry/);
    tested.conflicts++;
    assert.deepEqual(db.prepare('SELECT id FROM event ORDER BY id').all().map(x => x.id), ['blue/1', 'red/1', 'red/3']);
    assert.equal(append(db, seed[1]), 'replayed');
    assert.equal(db.prepare("SELECT count(*) n FROM ft WHERE ft MATCH 'retired'").get().n, 0);
    db.exec('DELETE FROM ft; INSERT INTO ft(rowid,body) SELECT rowid,body FROM event;');
    assert.equal(db.prepare("SELECT count(*) n FROM ft WHERE ft MATCH 'retired'").get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ft').get().n, 3);
    db.close();
    tested.orders++;
  }
  result.replication = tested;

  // Deliberately poor control: do corpus-level rank statistics reveal a denied addition?
  const acl = dbAt();
  acl.exec('CREATE VIRTUAL TABLE mixed USING fts5(body, allowed UNINDEXED)');
  const add = acl.prepare('INSERT INTO mixed VALUES(?,?)');
  const rank = acl.prepare("SELECT rowid,body FROM mixed WHERE mixed MATCH 'azure OR cobalt' AND allowed=1 ORDER BY bm25(mixed),rowid");
  add.run('azure', 1);
  add.run('cobalt', 1);
  for (let i = 0; i < 10; i++) add.run('gray', 1);
  const before = rank.all().map(r => r.body);
  for (let i = 0; i < 90; i++) add.run('azure', 0);
  const after = rank.all().map(r => r.body);
  assert.deepEqual(before, ['azure', 'cobalt']);
  assert.deepEqual(after, ['cobalt', 'azure']);
  const isolated = dbAt();
  isolated.exec('CREATE VIRTUAL TABLE visible USING fts5(body); CREATE TABLE events(id INTEGER PRIMARY KEY,body TEXT)');
  for (const row of acl.prepare('SELECT rowid,body FROM mixed WHERE allowed=1 ORDER BY rowid').all()) {
    isolated.prepare('INSERT INTO visible(rowid,body) VALUES (?,?)').run(row.rowid, row.body);
    isolated.prepare('INSERT INTO events VALUES (?,?)').run(row.rowid, row.body);
  }
  const projected = isolated.prepare("SELECT body FROM visible WHERE visible MATCH 'azure OR cobalt' ORDER BY bm25(visible),rowid").all().map(x=>x.body);
  assert.deepEqual(projected, before);
  result.allowedFilter = { before, after, projected };
  // Smoke test only. Production SQL must separately bound resources and parse a single SELECT.
  isolated.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  isolated.setAuthorizer((kind,table,column,schema) => {
    if (kind===auth.SQLITE_SELECT ||
        (kind===auth.SQLITE_FUNCTION && column==='count') ||
        (kind===auth.SQLITE_READ && table==='events' && ((schema==='main' && ['id', 'body'].includes(column)) || (column==='' && schema===null)))) return auth.SQLITE_OK;
    return auth.SQLITE_DENY;
  });
  const allowed = isolated.prepare('SELECT count(id) n FROM events').get().n;
  assert.equal(allowed,12);
  const negative = ["UPDATE events SET body='changed'", 'DELETE FROM events', 'PRAGMA user_version',
    'SELECT sqlite_version()', 'SELECT name FROM sqlite_schema', 'SELECT body FROM visible'];
  for (const sql of negative) assert.throws(() => isolated.prepare(sql).all(), /not authorized|prohibited|authorization denied/i);
  result.sql = { allowed, denied: negative.length };
  isolated.close();
  acl.close();

  // Structural C/D control. Same candidate documents, equal lengths and identical visible
  // hypothesis bundle. C ignores that bundle when ranking. D spends 1/4 on its probe term.
  const candidate = dbAt();
  candidate.exec('CREATE VIRTUAL TABLE choices USING fts5(body, cause UNINDEXED)');
  const insert = candidate.prepare('INSERT INTO choices VALUES(?,?)');
  const ordered = candidate.prepare("SELECT cause FROM choices WHERE choices MATCH ? ORDER BY bm25(choices),rowid");
  const rr = (list, id) => list.includes(id) ? 1 / (5 + list.indexOf(id)) : 0;
  function choose(raw, state, alpha) {
    if (alpha === 0) return raw[0];
    const score = id => (1-alpha)*rr(raw,id) + alpha*rr(state,id);
    return [...new Set([...raw,...state])].sort((a,b) => score(b)-score(a) || raw.indexOf(a)-raw.indexOf(b))[0];
  }
  assert.equal(choose([], ["proxy"], 0), undefined); // no state-only hit in the raw arm
  const scenarios = {};
  for (const condition of ['correct', 'stale', 'invalidated', 'corrected']) {
    const scores = { cases: 0, C_pair: 0, D_pair: 0, C_docs: 0, D_docs: 0, C_tools: 0, D_tools: 0 };
    for (const truth of ['proxy','token']) for (const docFirst of ['proxy','token']) for (const toolFirst of ['proxy','token']) {
      const invert = x => x === 'token' ? 'proxy' : 'token';
      const old = condition === 'correct' ? truth : invert(truth);
      const bundleTerm = condition === 'corrected' ? truth : condition === 'invalidated' ? null : old;
      const pair = {};
      for (const [kind, first] of [['docs',docFirst],['tools',toolFirst]]) {
        candidate.exec('DELETE FROM choices');
        for (const cause of [first, invert(first)]) insert.run((kind === 'docs' ? 'failure ' : 'inspect ') + '401 ' + cause, cause);
        const raw = ordered.all('401').map(r=>r.cause);
        const state = bundleTerm ? ordered.all(bundleTerm).map(r=>r.cause) : [];
        pair[kind] = { C: choose(raw, state, 0), D: choose(raw, state, bundleTerm ? 0.25 : 0) };
        for (const arm of ['C','D']) scores[arm+'_'+kind] += Number(pair[kind][arm] === truth);
      }
      for (const arm of ['C','D']) scores[arm+'_pair'] += Number(pair.docs[arm] === truth && pair.tools[arm] === truth);
      scores.cases++;
    }
    assert.equal(scores.C_pair, 2);
    assert.equal(scores.D_pair, ({correct:8,stale:0,invalidated:2,corrected:8})[condition]);
    scenarios[condition] = scores;
  }
  result.syntheticRanking = scenarios;
  candidate.close();

  // Approximate local cost only. Fixed-width synthetic corpus, no embedding or network.
  const file = join(dir, 'size.sqlite');
  const bench = dbAt(file);
  bench.exec(ddl);
  const n = 10000;
  const times = [];
  for (let i = 0; i < n; i++) {
    const item = ['writer/' + (i+1), ('batch' + (i % 100) + ' failure ' + i + ' ').padEnd(256,'x')];
    const start = performance.now();
    append(bench, item);
    times.push(performance.now() - start);
  }
  const search = bench.prepare('SELECT e.id FROM ft JOIN event e ON e.rowid=ft.rowid WHERE ft MATCH ? ORDER BY bm25(ft), e.id LIMIT 8');
  const queries = [];
  for (let i = 0; i < 300; i++) {
    const start = performance.now();
    assert.equal(search.all('batch' + (i%100)).length, 8);
    queries.push(performance.now() - start);
  }
  const percentiles = values => {
    values.sort((a,b)=>a-b);
    const p = q => +values[Math.ceil(q*values.length)-1].toFixed(3);
    return { p50:p(.5), p95:p(.95), p99:p(.99) };
  };
  bench.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  bench.close();
  result.localCost = { events: n, bodyBytes: 256, fileBytes: statSync(file).size, appendMs: percentiles(times), top8Of100Ms:percentiles(queries) };
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(dir, { recursive:true, force:true }); // Only this run's mkdtemp directory.
}
