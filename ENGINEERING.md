# Engineering walkthrough

## Reproduce the comparison

Use the [README setup](README.md) to start the bundled demo and run the checks.

Dual-write sample order updates during a backfill, then introduce a mismatch before requesting cutover.

## Verify the result

A clean replay converges on matching values. When a mismatch is present, the cutover check presents the discrepancy.

## Explain the tradeoff

Embedded PostgreSQL reproduces transaction and schema semantics. A deployed migration adds replication, load, lock contention, and operational rollback constraints.
