-- Registry data has its own retention basis. It is never indexed as history.
CREATE TABLE families(
  id TEXT PRIMARY KEY, owner TEXT, publishers TEXT, suite TEXT, serial INTEGER DEFAULT 0, watch TEXT
);
CREATE TABLE editions(
  id TEXT PRIMARY KEY, family TEXT REFERENCES families, parent TEXT, body BLOB, digest TEXT,
  media TEXT, pins TEXT, semantics TEXT, vectors TEXT, created INTEGER
);
CREATE TABLE controls(
  id TEXT PRIMARY KEY, family TEXT REFERENCES families, serial INTEGER, kind TEXT,
  track TEXT, edition TEXT REFERENCES editions, predecessor TEXT, issuer TEXT, issued INTEGER,
  reason TEXT, UNIQUE(family,serial)
);
CREATE TABLE runs(
  id TEXT PRIMARY KEY, work TEXT REFERENCES tasks, parent TEXT REFERENCES runs, manifest TEXT, digest TEXT,
  owner TEXT, made INTEGER
);
CREATE TABLE pointers(
  work TEXT, generation INTEGER, run TEXT REFERENCES runs, attempt TEXT, actor TEXT, at INTEGER,
  PRIMARY KEY(work,generation)
);
CREATE TABLE consumption(
  id TEXT PRIMARY KEY, run TEXT, attempt TEXT, edition TEXT, digest TEXT, actor TEXT,
  witness TEXT, at INTEGER
);
CREATE TABLE proofs(
  id TEXT PRIMARY KEY, run TEXT, attempt TEXT, actor TEXT, output TEXT, evidence TEXT,
  fence TEXT, valid_until INTEGER
);
CREATE TABLE accepted(
  id TEXT PRIMARY KEY, proof TEXT UNIQUE REFERENCES proofs, evidence TEXT, committed INTEGER
);
CREATE TABLE comparisons(
  id TEXT PRIMARY KEY, producer TEXT, consumer TEXT, suite TEXT, result TEXT, witness TEXT, at INTEGER
);
CREATE TABLE watches(
  family TEXT PRIMARY KEY, digest TEXT, changed INTEGER, change_id TEXT
);
CREATE TABLE proposals(
  id TEXT PRIMARY KEY, fingerprint TEXT, issuer TEXT, state TEXT, publication TEXT
);
CREATE TABLE reviewed(
  task TEXT, family TEXT, serial INTEGER, generation INTEGER, reason TEXT,
  PRIMARY KEY(task,family,serial,generation)
);
CREATE TABLE dependencies(
  run TEXT, family TEXT, edition TEXT, actor TEXT, work TEXT, generation INTEGER,
  PRIMARY KEY(run,family)
);
CREATE TABLE handoffs(
  id TEXT PRIMARY KEY, exchange TEXT, actor TEXT, terms TEXT, kind TEXT, created INTEGER
);
