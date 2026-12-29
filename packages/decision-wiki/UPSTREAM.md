# Decision Wiki source

The standalone plugin, tests, license, decisions and core originate at
[Kastalien Research Decision Wiki 321c669](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
The top-level lockfile retains that release for comparison. This package is
an isolated candidate. The original project's own checkout configuration
is deliberately excluded. Applications keep their version 1 configuration.

The local changes expose src/v1.ts, serialize projection and replacement
through one writer fence for standalone and bundled clients, publish complete
files atomically and let the Unicomplex adapter request another full delivery
for a scoped channel message. Standalone has no project broker dependency.
Run `node --test test/*.test.ts` with Node 24 in the unpacked distribution.
Keep exactly one hook owner per project per client. Never run old and new
writers concurrently on the same live wiki.
