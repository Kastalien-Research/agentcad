PRAGMA user_version=1;
CREATE TABLE identity(
  project TEXT PRIMARY KEY, root TEXT NOT NULL, authority TEXT NOT NULL, secret BLOB NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1, features TEXT NOT NULL, reminders TEXT
);
CREATE TABLE sessions(
  sid TEXT PRIMARY KEY, actor TEXT NOT NULL, host TEXT NOT NULL, session TEXT NOT NULL,
  child TEXT NOT NULL, worktree TEXT NOT NULL, expires INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, scope TEXT NOT NULL, context INTEGER NOT NULL DEFAULT 1,
  UNIQUE(host,session,child,worktree)
);
CREATE TABLE grants(
  id TEXT PRIMARY KEY, credential TEXT UNIQUE NOT NULL, actor TEXT NOT NULL, roles TEXT NOT NULL,
  sid TEXT REFERENCES sessions, audience TEXT, expires INTEGER NOT NULL, destination TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE receipts(
  issuer TEXT REFERENCES grants, request TEXT, signature TEXT, result TEXT, expires INTEGER,
  PRIMARY KEY(issuer,request)
);
CREATE TABLE tasks(
  task TEXT PRIMARY KEY, owner TEXT, generation INTEGER, modules TEXT, scopes TEXT, families TEXT,
  assumptions TEXT, upstream TEXT, lease INTEGER, routed INTEGER
);
CREATE TABLE changes(
  id TEXT PRIMARY KEY, producer TEXT, family TEXT, delta TEXT, happened INTEGER, serial INTEGER,
  proposal TEXT, severity TEXT
);
CREATE TABLE exchanges(
  id TEXT PRIMARY KEY, change_id TEXT REFERENCES changes, task TEXT REFERENCES tasks,
  generation INTEGER NOT NULL, reasons TEXT, opened INTEGER, status TEXT NOT NULL, disposition TEXT,
  UNIQUE(change_id,task)
);
CREATE TABLE requests(
  position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchange TEXT REFERENCES exchanges,
  task TEXT REFERENCES tasks, generation INTEGER, author TEXT, target TEXT, modules TEXT, body TEXT,
  arrived INTEGER, ack TEXT, retired INTEGER DEFAULT 0, tick INTEGER DEFAULT -1
);
CREATE INDEX pending ON requests(target,ack,retired);
CREATE TABLE messages(
  position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, exchange TEXT REFERENCES exchanges,
  request TEXT REFERENCES requests(id), task TEXT, author TEXT, recipient TEXT, kind TEXT, body TEXT,
  created INTEGER, parent TEXT, hub TEXT, readback INTEGER
);
CREATE TABLE pings(
  position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, request TEXT REFERENCES requests(id),
  tick INTEGER, target TEXT, dispatched INTEGER, received INTEGER, UNIQUE(request,tick)
);
CREATE TABLE xrefs(
  id TEXT PRIMARY KEY, task TEXT REFERENCES tasks, family TEXT, property TEXT, edition TEXT,
  basis TEXT, source TEXT, run TEXT, actor TEXT, created INTEGER, checked INTEGER,
  reviewed INTEGER, active INTEGER DEFAULT 1
);
CREATE INDEX dependent ON xrefs(family,task,active);
CREATE TABLE route_log(id TEXT PRIMARY KEY, exchange TEXT, phase TEXT, details TEXT, at INTEGER);
CREATE TABLE offers(
  id TEXT PRIMARY KEY, exchange TEXT REFERENCES exchanges, generation INTEGER, issuer TEXT,
  recipient TEXT, request TEXT REFERENCES requests(id), terms TEXT, replaced_by TEXT, accepted TEXT
);
CREATE TABLE outcomes(
  id TEXT PRIMARY KEY, proposal TEXT REFERENCES offers, actor TEXT, message TEXT REFERENCES messages(id),
  evidence TEXT, at INTEGER
);
