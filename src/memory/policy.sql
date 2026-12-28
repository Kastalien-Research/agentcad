-- The recovery authority survives replacement of an audience database.
CREATE TABLE vaults(
  name TEXT PRIMARY KEY, id TEXT UNIQUE, owner TEXT, incarnation TEXT, generation INTEGER,
  retention INTEGER, quota INTEGER, classes TEXT, standing TEXT, active INTEGER DEFAULT 1, checkpoint INTEGER DEFAULT 0
);
CREATE TABLE suppressed(
  vault TEXT, category TEXT, identity TEXT, PRIMARY KEY(vault,category,identity)
);
CREATE TABLE snapshots(id TEXT PRIMARY KEY,vault TEXT,incarnation TEXT,signature TEXT,expires INTEGER);
CREATE TABLE admissions(vault TEXT,eid TEXT,expires INTEGER,PRIMARY KEY(vault,eid));
CREATE TABLE vetoes(vault TEXT,eid TEXT,reason TEXT,PRIMARY KEY(vault,eid));
CREATE TABLE quotas(vault TEXT,actor TEXT,quota INTEGER,PRIMARY KEY(vault,actor));
CREATE TABLE releases(
  source TEXT, event TEXT, destination TEXT, copy TEXT, created INTEGER,
  PRIMARY KEY(source,event,destination)
);
CREATE TABLE leases(
  id TEXT PRIMARY KEY, binding TEXT, vault TEXT, expires INTEGER, metadata TEXT
);
CREATE TABLE feeds(
  issuer TEXT, workspace TEXT, epoch TEXT, start INTEGER, cut INTEGER, generation INTEGER,
  expires INTEGER, PRIMARY KEY(issuer,workspace)
);
CREATE TABLE journal(
  issuer TEXT, workspace TEXT, sequence INTEGER, signature TEXT,
  PRIMARY KEY(issuer,workspace,sequence)
);
CREATE TABLE hub_links(
  actor TEXT PRIMARY KEY, agent TEXT UNIQUE, workspace TEXT, team_run TEXT, is_service INTEGER, import_types TEXT
);
CREATE TABLE hub_posts(
  local TEXT PRIMARY KEY, external TEXT, details TEXT, verified INTEGER
);
CREATE TABLE witnesses(
  id TEXT PRIMARY KEY, actor TEXT, sid TEXT, attempt TEXT, phase TEXT, packet TEXT,
  basis TEXT, at INTEGER, expires INTEGER
);
CREATE TABLE catalog(
  vault TEXT, version TEXT, tools TEXT, active INTEGER, PRIMARY KEY(vault,version)
);
CREATE TABLE dictionaries(id TEXT PRIMARY KEY,vault TEXT,version TEXT,body TEXT,cut INTEGER);
CREATE TABLE routes(
  vault TEXT, scope TEXT, label TEXT, event TEXT, PRIMARY KEY(vault,scope,label)
);
CREATE TABLE writer_fences(grant_id TEXT PRIMARY KEY REFERENCES grants, incarnation TEXT);
CREATE TABLE feed_rules(
  vault TEXT, actor TEXT, epoch TEXT, start INTEGER, historical INTEGER,
  PRIMARY KEY(vault,actor)
);
CREATE TABLE feed_writers(vault TEXT PRIMARY KEY, grant_id TEXT REFERENCES grants);
