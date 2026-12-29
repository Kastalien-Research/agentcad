// The live contract and message authority is independent of archive availability.
export const registrySchema = `
CREATE TABLE hub_routes(actor TEXT PRIMARY KEY, agent TEXT UNIQUE, workspace TEXT, team_run TEXT);
CREATE TABLE hub_changes(change_id TEXT PRIMARY KEY, remote TEXT, impacts TEXT);
CREATE TABLE assignments (
  problem TEXT PRIMARY KEY, owner TEXT, generation INTEGER, modules TEXT,
  lease INTEGER, active INTEGER DEFAULT 1
);
CREATE TABLE dependencies (
  problem TEXT, source TEXT, property TEXT, edition TEXT, basis TEXT, run TEXT,
  PRIMARY KEY(problem,source,property,edition,basis,run)
);
CREATE TABLE exchanges (
  id TEXT PRIMARY KEY, change_id TEXT, problem TEXT, producer TEXT, generation INTEGER,
  reasons TEXT, initiated INTEGER, created INTEGER, resolution TEXT, impact TEXT,
  UNIQUE(change_id,problem)
);
CREATE TABLE requests (
  position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchange_id TEXT, problem TEXT,
  generation INTEGER, author TEXT, target TEXT, modules TEXT, body TEXT, arrival INTEGER,
  interval_ms INTEGER, window_ms INTEGER, next_ping INTEGER, ack TEXT, retired INTEGER DEFAULT 0,
  message TEXT
);
CREATE TABLE posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchange_id TEXT, problem TEXT, request TEXT,
  author TEXT, target TEXT, role TEXT, content TEXT, at INTEGER, hub TEXT, readback TEXT
);
CREATE TABLE pings (
  id TEXT PRIMARY KEY, request TEXT, target TEXT, slot INTEGER, at INTEGER,
  status TEXT, attempts INTEGER DEFAULT 0, retry_at INTEGER, delivered INTEGER, UNIQUE(request,slot)
);
CREATE TABLE polls(source TEXT PRIMARY KEY, serial INTEGER, digest TEXT);
CREATE TABLE sources(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, source TEXT, serial INTEGER,
  producer TEXT, proposed TEXT, properties TEXT, summary TEXT, at INTEGER, extra TEXT,
  UNIQUE(source,serial)
);
CREATE TABLE dispositions(
  change_id TEXT, problem TEXT, generation INTEGER, verdict TEXT, evidence TEXT,
  PRIMARY KEY(change_id,problem,generation)
);
CREATE TABLE families(id TEXT PRIMARY KEY, owner TEXT, suite TEXT, required TEXT, track TEXT, serial INTEGER, head TEXT);
CREATE TABLE editions(id TEXT PRIMARY KEY, family TEXT, digest TEXT, contents BLOB, deps TEXT, detail TEXT, withdrawn INTEGER);
CREATE TABLE published(id TEXT PRIMARY KEY, family TEXT, edition TEXT, serial INTEGER, previous TEXT,
  actor TEXT, at INTEGER, status TEXT, UNIQUE(family, serial));
CREATE TABLE runs(id TEXT PRIMARY KEY, owner TEXT, work TEXT, digest TEXT, manifest TEXT, parent TEXT, at INTEGER);
CREATE TABLE active(work TEXT PRIMARY KEY, run TEXT, generation INTEGER);
CREATE TABLE loaded(run TEXT, attempt INTEGER, actor TEXT, edition TEXT, digest TEXT, at INTEGER,
  PRIMARY KEY(run,attempt,actor,edition));
CREATE TABLE pointer_history(work TEXT,generation INTEGER,run TEXT,at INTEGER,PRIMARY KEY(work,generation));
CREATE TABLE compatibility(producer TEXT,consumer TEXT,suite TEXT,verdict TEXT,evidence TEXT,at INTEGER);
CREATE TABLE checks(id TEXT PRIMARY KEY, run TEXT, attempt INTEGER, epoch INTEGER, digest TEXT,
  evidence TEXT, expires INTEGER, accepted INTEGER);
`;
