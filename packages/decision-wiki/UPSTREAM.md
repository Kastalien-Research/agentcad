# Decision Wiki engine

Based on [Kastalien Research Decision Wiki 321c669](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055), with its MIT license, decisions, CLI, plugin and tests. Unicomplex keeps that source pinned as a comparison target. The package exports the project format v1 interface through `api.ts`. This candidate adds an optional, per-recipient delivery check to the local integration. The standalone hook has no Hub dependency.

Run `node --test packages/decision-wiki/test/*.test.ts` on Node 24+. Copy the package directory into an isolated profile to exercise the CLI without Unicomplex. Select exactly one hook owner in a project. Installing or building the package never upgrades a project or recreates a missing ledger.
