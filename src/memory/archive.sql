PRAGMA user_version=1;
CREATE TABLE identity(id TEXT, incarnation TEXT, checkpoint INTEGER, invalidation INTEGER);
CREATE TABLE streams(
  sid TEXT PRIMARY KEY, namespace TEXT UNIQUE, actor TEXT, host TEXT, scope TEXT, parent TEXT,
  opened INTEGER, closed INTEGER, next INTEGER DEFAULT 1, generation INTEGER DEFAULT 1
);
CREATE TABLE positions(
  sid TEXT REFERENCES streams, pos INTEGER, last INTEGER, nonce TEXT, native TEXT UNIQUE, eid TEXT,
  fingerprint TEXT, PRIMARY KEY(sid,pos), UNIQUE(sid,nonce)
);
CREATE TABLE events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, eid TEXT UNIQUE, sid TEXT REFERENCES streams,
  kind TEXT, role TEXT, observed INTEGER, admitted INTEGER, expires INTEGER, context INTEGER,
  turn TEXT, step TEXT, call TEXT, action TEXT, fidelity TEXT, size INTEGER, hash TEXT, meta TEXT
);
CREATE INDEX turn_window ON events(sid,turn,seq);
CREATE INDEX lifetime ON events(expires);
CREATE INDEX action_events ON events(action,seq);
CREATE TABLE parts(
  eid TEXT REFERENCES events(eid) ON DELETE CASCADE, part INTEGER, data BLOB, PRIMARY KEY(eid,part)
);
CREATE TABLE links(
  source TEXT REFERENCES events(eid) ON DELETE CASCADE, relation TEXT,
  target TEXT REFERENCES events(eid) ON DELETE CASCADE, PRIMARY KEY(source,relation,target)
);
CREATE INDEX reverse_links ON links(target);
CREATE TABLE veto(eid TEXT PRIMARY KEY, reason TEXT);
CREATE VIRTUAL TABLE search USING fts5(body, tokenize='unicode61 remove_diacritics 0');
INSERT INTO search(search,rank) VALUES('secure-delete',1);
