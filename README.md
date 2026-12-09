# SchemaShift

SchemaShift stages a live migration of fictional orders from a single legacy table into separate order and customer tables. The database is real PostgreSQL running through PGlite in WebAssembly. There is no PostgreSQL network server in the local demo.

## Run

Use Node.js 24 or newer and run these commands from this folder.

```console
npm ci
node server.mts
node --test
node cli.mts
```

Open [the migration workbench](http://127.0.0.1:8182/). Browser changes are saved in the local `data/` directory. Restarting the server keeps the checkpoint. Start with another directory by setting `SCHEMASHIFT_DATA`. The CLI demonstrates the entire workflow on a fresh memory database.

## Demo

1. Enable dual writes. Copy a batch and add or revise an order while copying.
2. Finish the backfill. The checkpoint stays at the original high-water mark, and the trigger has already copied later orders.
3. Inject a mismatch and try cutover. The full outer join detects the changed record, and the transaction rejects the switch.
4. Repair the difference and switch. Add another order to see it land in the normalized schema.

## Engineering decisions

- The trigger and source mutation run in one PostgreSQL transaction. Unique customer email and order IDs keep retries from adding extra records. Target upserts compare revisions so an older row cannot replace a newer one.
- The backfill scans by primary key. Each transaction advances the cursor with the batch, and the queue serializes HTTP mutations in one process. There is no multi-process file sharing in the demo.
- Cutover locks the control row and checks the complete projections. It rejects missing, extra, or changed rows. After cutover, legacy rows remain a snapshot. The app does not model a reverse migration, multi-process replication, or schema changes like altering a busy table in place.
- The app accepts bounded demo actions as JSON. The SQL and seed live in the repository. Production adapters would add customer identity policies, batch observability, CDC or cross-service coordination, and a separately designed compatibility window.

The integration suite covers live writes during backfill, dirty-cutover rejection, repair, target-only writes, and reopen with a durable checkpoint. [PGlite documentation](https://pglite.dev/docs/)

[Engineering walkthrough](ENGINEERING.md) covers a reproducible comparison, the expected evidence, and the model boundary.
