-- Proposed single-vault layout. Fresh database fixture, never apply to Hub data.
-- The broker owns this file. No agent or query worker opens it.
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA trusted_schema=OFF;
PRAGMA secure_delete=ON;
PRAGMA user_version=1;

CREATE TABLE vault(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  project TEXT NOT NULL, vault_id TEXT NOT NULL, authority_id TEXT NOT NULL,
  policy_epoch INTEGER NOT NULL CHECK(policy_epoch>0),
  retention_epoch INTEGER NOT NULL CHECK(retention_epoch>0),
  rules_version TEXT NOT NULL, redactor_version TEXT NOT NULL
) STRICT;
-- The current incarnation and destructive watermark are backed by a separate
-- authority. A restored file cannot authenticate its own recovery record.
CREATE TABLE recovery(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  vault_incarnation TEXT NOT NULL UNIQUE, authority_serial INTEGER NOT NULL,
  writer_fence INTEGER NOT NULL, serving INTEGER NOT NULL CHECK(serving IN (0,1))
) STRICT;
CREATE TABLE grant_rule(
  principal TEXT NOT NULL, verb TEXT NOT NULL, destination TEXT NOT NULL,
  valid_until_ms INTEGER NOT NULL, epoch INTEGER NOT NULL,
  PRIMARY KEY(principal,verb,destination)
) STRICT, WITHOUT ROWID;

CREATE TABLE stream(
  sid TEXT PRIMARY KEY, issuer TEXT NOT NULL, incarnation TEXT NOT NULL,
  principal TEXT NOT NULL, host TEXT NOT NULL, session_ref TEXT NOT NULL,
  child_ref TEXT NOT NULL, adapter TEXT NOT NULL, capability_json TEXT NOT NULL,
  next_position INTEGER NOT NULL DEFAULT 1 CHECK(next_position>0),
  retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN(0,1)),
  UNIQUE(issuer,incarnation,host,session_ref,child_ref,adapter)
) STRICT;
-- Positions are local to one writer incarnation. Gaps reserve a closed interval.
CREATE TABLE receipt(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  eid TEXT NOT NULL UNIQUE,
  sid TEXT NOT NULL REFERENCES stream(sid),
  pos INTEGER NOT NULL CHECK(pos>0), end_pos INTEGER NOT NULL CHECK(end_pos>=pos),
  nonce TEXT NOT NULL,
  -- Destroy the keyed equality check when suppressed. No payload replay then.
  fingerprint BLOB CHECK(fingerprint IS NULL OR length(fingerprint)=32),
  admitted_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL CHECK(expires_ms>admitted_ms),
  UNIQUE(sid,pos), UNIQUE(sid,nonce)
) STRICT;
CREATE INDEX due ON receipt(expires_ms,seq);
-- Retention may remove event detail and payload while a replay fence survives.
CREATE TABLE event(
  eid TEXT PRIMARY KEY REFERENCES receipt(eid),
  version INTEGER NOT NULL CHECK(version=1),
  observed_ms INTEGER, turn_ref TEXT, step_ref TEXT, call_ref TEXT,
  context_epoch INTEGER NOT NULL CHECK(context_epoch>=0),
  scope_ref TEXT NOT NULL, kind TEXT NOT NULL,
  fidelity TEXT NOT NULL CHECK(fidelity IN ('exact','redacted','truncated','metadata','gap')),
  provenance TEXT NOT NULL CHECK(provenance IN ('adapter','journal','report','derived','control')),
  origin_ref TEXT, policy_epoch INTEGER NOT NULL, redactor TEXT NOT NULL,
  media TEXT, nbytes INTEGER NOT NULL CHECK(nbytes BETWEEN 0 AND 8388608),
  digest BLOB, fields_json TEXT NOT NULL,
  CHECK((fidelity IN ('metadata','gap') AND nbytes=0 AND digest IS NULL)
     OR (fidelity IN ('exact','redacted','truncated') AND digest IS NOT NULL AND length(digest)=32))
) STRICT;
CREATE INDEX by_scope ON event(scope_ref,kind,eid);
CREATE INDEX by_call ON event(call_ref,kind);
CREATE INDEX by_turn ON event(turn_ref,step_ref);
CREATE TABLE chunk(
  eid TEXT NOT NULL REFERENCES event(eid) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part BETWEEN 0 AND 127),
  body BLOB NOT NULL CHECK(length(body) BETWEEN 1 AND 65536),
  PRIMARY KEY(eid,part)
) STRICT, WITHOUT ROWID;
-- An edge points backward to a previously committed event. No dangling private IDs.
CREATE TABLE edge(
  source TEXT NOT NULL REFERENCES event(eid) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  target TEXT NOT NULL REFERENCES event(eid) ON DELETE CASCADE,
  CHECK(source<>target), PRIMARY KEY(source,relation,target)
) STRICT, WITHOUT ROWID;
CREATE INDEX dependents ON edge(target,relation,source);
CREATE TABLE importer(
  binding TEXT PRIMARY KEY, source_epoch TEXT NOT NULL, start_after INTEGER NOT NULL,
  through_sequence INTEGER NOT NULL CHECK(through_sequence>=start_after),
  checkpoint TEXT NOT NULL, lease_fence INTEGER NOT NULL, lease_until_ms INTEGER NOT NULL
) STRICT;
-- Stable opaque source identities precede event ID allocation. They include
-- upstream identity, never this importing writer's current incarnation.
CREATE TABLE source_map(
  source_tag BLOB PRIMARY KEY, eid TEXT NOT NULL UNIQUE REFERENCES receipt(eid),
  CHECK(length(source_tag)=32)
) STRICT, WITHOUT ROWID;
CREATE TABLE deny_source(
  source_tag BLOB PRIMARY KEY CHECK(length(source_tag)=32),
  authority_serial INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE deny_position(
  sid TEXT NOT NULL, pos INTEGER NOT NULL CHECK(pos>0), authority_serial INTEGER NOT NULL,
  PRIMARY KEY(sid,pos)
) STRICT, WITHOUT ROWID;
-- Closed intervals record the known coverage of the authorized input, never
-- the absence of real events. The writer checks overlap and contiguity.
CREATE TABLE coverage(
  sid TEXT NOT NULL REFERENCES stream(sid), lo INTEGER NOT NULL CHECK(lo>0),
  hi INTEGER NOT NULL CHECK(hi>=lo), boundary TEXT NOT NULL,
  PRIMARY KEY(sid,lo)
) STRICT, WITHOUT ROWID;
-- Tombstones can precede the targeted event, so intentionally no FK.
CREATE TABLE suppression(
  target_eid TEXT PRIMARY KEY, denied_epoch INTEGER NOT NULL,
  reason TEXT NOT NULL, suppressed_ms INTEGER NOT NULL
) STRICT;
-- An adjudicated veto cannot disappear merely because a counterexample expired.
CREATE TABLE veto(
  claim_eid TEXT PRIMARY KEY, disabled_ms INTEGER NOT NULL, rule_version TEXT NOT NULL
) STRICT;
CREATE TABLE outbox(
  publication_id TEXT PRIMARY KEY, source_eid TEXT NOT NULL,
  target_binding TEXT NOT NULL, policy_epoch INTEGER NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('offer','withdraw')),
  public_eid TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','acked','cancelled')),
  UNIQUE(target_binding,public_eid,action)
) STRICT;
-- Rebuildable. Insert only the text view authorized for every vault reader.
-- Position and search text never reach untrusted SQL.
CREATE TABLE search_doc(
  docid INTEGER PRIMARY KEY, eid TEXT NOT NULL UNIQUE REFERENCES event(eid)
) STRICT;
CREATE VIRTUAL TABLE terms USING fts5(body, tokenize='unicode61 remove_diacritics 0');
INSERT INTO terms(terms,rank) VALUES('secure-delete',1);
CREATE TABLE projection(
  name TEXT PRIMARY KEY, version TEXT NOT NULL, through_seq INTEGER NOT NULL,
  policy_epoch INTEGER NOT NULL, retention_epoch INTEGER NOT NULL,
  earliest_expiry_ms INTEGER, dirty INTEGER NOT NULL CHECK(dirty IN (0,1))
) STRICT;
-- Audit is out of the searchable evidence set. A separate operational sink
-- may implement this table. Its rows never produce evidence or authority.
CREATE TABLE exposure(
  rid TEXT PRIMARY KEY, subject_ref TEXT NOT NULL, request_ref TEXT NOT NULL,
  stage TEXT NOT NULL, manifest_digest BLOB NOT NULL, recorded_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
) STRICT;
