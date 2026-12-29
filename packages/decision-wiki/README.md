# Decision Wiki 0.2.0-uc.1

This standalone candidate derives from [Kastalien Research's Decision Wiki at
321c6691](https://github.com/Kastalien-Research/decision-wiki/tree/321c6691e0e70d4b9afb606de2e3f34401612055).
It retains the [MIT license](LICENSE), decisions including [D-0010](decisions/D-0010.md),
tests, CLI, plugin hooks and skills. The Unicomplex root keeps the upstream pin for
comparison. The package has no runtime dependencies or Hub requirement.

From this directory on Node 24.15.0, run the tests and inspect an existing
synthetic wiki with these commands.

```sh
node --test --test-concurrency=3 test/*.test.ts
bin/decision-wiki -C "$TEST_PROJECT" lint
```

`src/v1.ts` exports the version 1 Markdown and configuration interface for
the Node 22 bundle. Both distributions use `withLedgerWriter` around the
supersession check, append and page generation. The lock is a local SQLite
reservation in the configured wiki state directory. Process exit releases
it. Earlier writers without this protocol and ledgers on separate machines
do not share that guarantee. Markdown remains authoritative and generation
can fail after an append. Read the saved record and check the index before
retrying a failed write. Never overwrite a changed indexed hash to clear lint.

The optional pending-request callback belongs to the Unicomplex integration.
The standalone CLI does not infer a message from tool input. Both keep
independent receipts per agent, wait for the host boundary and clear receipt
state on compaction. Use one hook owner per project and client.

From the repository root, `pnpm test:wiki` exercises two host transports,
linked worktrees, concurrent standalone and mixed writes, a scoped reread,
and an isolated copy of the old CLI reading new records. The package remains
private for evaluation. Do not replace installed handlers, enroll other
projects or restore old data to roll back the program. For a selected pilot,
retire old sessions first, inventory both clients' effective hooks, save
current records and pending requests, and start fresh contexts. Keep writes
held if either distribution cannot read the complete ledger.
