-- Coordination is a mandatory control service for participating runs.
-- No archive table, embedding or memory cursor participates in this schema.
CREATE TABLE operations(actor TEXT, key TEXT, hash TEXT, response TEXT, PRIMARY KEY(actor,key));
CREATE TABLE authority(id INTEGER PRIMARY KEY, revision INTEGER);
INSERT INTO authority VALUES(1,0);
CREATE TABLE families(family TEXT PRIMARY KEY, owner TEXT, suite TEXT, serial INTEGER,
                      head TEXT, pinned_file TEXT, tree TEXT, last_digest TEXT, required TEXT);
CREATE TABLE editions(edition TEXT PRIMARY KEY, family TEXT REFERENCES families, digest TEXT,
                      artifact BLOB, dependencies TEXT, semantics TEXT, vectors TEXT, issued INTEGER,
                      published INTEGER, withdrawn INTEGER);
CREATE TABLE changes(serial INTEGER PRIMARY KEY, change TEXT UNIQUE, family TEXT REFERENCES families,
                     edition TEXT, previous TEXT, kind TEXT, properties TEXT, author TEXT,
                     summary TEXT, time INTEGER, material INTEGER, proposal TEXT,
                     UNIQUE(family,change));
CREATE TABLE proposals(id TEXT PRIMARY KEY REFERENCES changes(change), expected INTEGER,
                       extra TEXT, status TEXT, publication TEXT);
CREATE TABLE assignments(work TEXT PRIMARY KEY, owner TEXT, channel TEXT, modules TEXT,
                         generation INTEGER, lease INTEGER, retired TEXT);
CREATE TABLE refs(id TEXT PRIMARY KEY, work TEXT REFERENCES assignments, family TEXT,
                  property TEXT, edition TEXT, relation TEXT, run TEXT, evidence TEXT,
                  checked INTEGER, reviewed INTEGER, active INTEGER, downstream TEXT);
CREATE INDEX dependencies ON refs(family);
CREATE TABLE contacts(exchange TEXT PRIMARY KEY, change TEXT REFERENCES changes(change), work TEXT,
                      producer TEXT, recipient TEXT, generation INTEGER, channel TEXT, reasons TEXT,
                      state TEXT, first_contact INTEGER, disposition TEXT, confirmation TEXT,
                      impact TEXT, UNIQUE(change,work,generation));
CREATE TABLE requests(request TEXT PRIMARY KEY, exchange TEXT REFERENCES contacts, recipient TEXT,
                      modules TEXT, created INTEGER, span INTEGER, until_time INTEGER,
                      last_slot INTEGER, seen INTEGER, replied TEXT, replaced INTEGER);
CREATE TABLE messages(position INTEGER PRIMARY KEY, message TEXT UNIQUE, exchange TEXT REFERENCES contacts,
                      request TEXT, parent TEXT, author TEXT, content TEXT, created INTEGER, hub TEXT);
CREATE TABLE pings(id INTEGER PRIMARY KEY, ping TEXT UNIQUE, request TEXT REFERENCES requests,
                   slot INTEGER, due INTEGER, dispatched INTEGER, receipt INTEGER,
                   UNIQUE(request,slot));
CREATE TABLE outbox(id TEXT PRIMARY KEY, actor TEXT, operation TEXT, arguments TEXT,
                    object TEXT, state TEXT, remote TEXT);
CREATE TABLE runs(run TEXT PRIMARY KEY, work TEXT, owner TEXT, parent TEXT,
                  manifest TEXT, digest TEXT, status TEXT);
CREATE TABLE active(work TEXT PRIMARY KEY, run TEXT REFERENCES runs, generation INTEGER, attempt INTEGER);
CREATE TABLE loads(id TEXT PRIMARY KEY, run TEXT, attempt INTEGER, generation INTEGER, actor TEXT,
                   manifest TEXT, inputs TEXT, time INTEGER);
CREATE TABLE verification(id TEXT PRIMARY KEY, run TEXT, generation INTEGER, attempt INTEGER, verifier TEXT,
                          proof TEXT, revision INTEGER, deadline INTEGER);
CREATE TABLE acceptance(id TEXT PRIMARY KEY, verification TEXT, committed INTEGER, evidence TEXT);
CREATE TABLE pairs(producer TEXT, consumer TEXT, suite TEXT, evidence TEXT, result TEXT,
                   PRIMARY KEY(producer,consumer,suite,evidence));
CREATE TABLE agreements(exchange TEXT, actor TEXT, terms TEXT, time INTEGER,
                        PRIMARY KEY(exchange,actor,terms));
