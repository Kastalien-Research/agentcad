# Decision Wiki engine in Unicomplex

The starting source is [Kastalien Research Decision Wiki at 321c6691e0e70d4b9afb606de2e3f34401612055](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
The original [MIT license](LICENSE), decisions, tests, standalone hooks,
CLI, experimental fixtures and distribution metadata accompany this copy.
The upstream project's own enrollment and developer configuration do not
select this checkout's wiki. The root package retains the upstream pin.

Both distributions use the [v1 interface](src/v1.ts). This branch adds
a process-shared SQLite writer reservation in the project's configured
state directory, durable publication of complete files, checks for invalid
indexes and exhaustion of four-digit IDs, and per-context delivery tracking
for Unicomplex's optional directed review callback. One upstream hook test
now expects the persistent writer database alongside the session file.
The standalone CLI needs Node 24 and works without a Hub, project memory
or Python. Running hooks and sharing the ledger are separate choices.

Use `pnpm test:wiki` under Node 22 in the root checkout. Under Node 24 run
`pnpm test:wiki:standalone` there. The second command packs an offline
tarball, extracts it outside the checkout, records a replacement of a
pinned CLI decision and tests both readers in fresh sessions. No registry
publication or installation occurs. The upstream version string is retained
for the source comparison. Use the commit SHA to identify this candidate.

Keep one active hook owner per client and project. Use an isolated profile
and finish prior sessions before changing artifacts. Preserve open review
and Stop obligations. To reverse a trial, retire its sessions, point the
isolated profile at the pinned distribution and start fresh sessions.
Keep the current Markdown and index. If either reader rejects the ledger,
hold writes and reconcile the files. The upstream writer does not participate
in the new lock. Never race a pinned writer against the candidate. The
reservation covers cooperating processes on the same local filesystem and
state directory. Individual files publish atomically. A crash between a
decision and regenerated pages still requires inspection and regeneration.
