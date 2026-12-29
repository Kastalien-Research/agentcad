# Decision Wiki package

Based on Kastalien Research’s [321c669](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055) under the included MIT license. The original tests and decisions accompany this copy. The project-specific development wiki, experiments and grader remain upstream. Run `node --test test/*.test.ts` with Node 24 from this directory.

Unicomplex imports `src/v1.ts` when building its own plugin. Both distributions serialize ledger writes under `decisionsDir/.decision-write`. After a writer crash, stop all writers and inspect the ledger, index and pages before removing the empty lock directory. Run `generate` and `lint --strict` after repair. Older writers do not use this protocol. Keep them stopped during a trial. The bundled plugin can also request another complete delivery for scoped messages through the host adapter.
