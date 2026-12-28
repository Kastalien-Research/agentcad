# Decision Wiki source and compatibility

This package starts from [Decision Wiki 321c6691e0e70d4b9afb606de2e3f34401612055](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
The [MIT license](LICENSE), [decision records](decisions/D-0010.md), CLI,
plugin metadata, skills, hooks and standalone tests are retained. The parent
repository keeps the same external dependency for comparison. No project
configuration or active enrollment is included.

[index.ts](index.ts) exposes the version 1 interface to the bundled plugin.
The optional inbox callback in `src/core/hooks.ts` checks requests under
the existing session lock. The package retains per-module message positions
only when the host has completed delivery. Compaction clears those positions.
Standalone commands use the same core with no inbox or Hub dependency.
No change to the project configuration version or decision format is required.

Copy this directory alone to a disposable location with Node 24. From the
copy run `node --test test/*.test.ts` and `bin/decision-wiki -C /path/to/fixture lint`.
The outer repository's `pnpm test:wiki` also copies the candidate and pinned
package into a temporary directory and compares their held responses and the
project ledger. This is an unreleased candidate. Keep existing installations
on their selected versions and use only one delivery owner per client and project.
