---
title: Limitations
description: What chord-postgres does not do, and the assumptions it makes about chord, the database and your process.
sidebar:
  order: 9
---

These are the limits I know about. Each one is a design decision or an assumption, not a bug waiting to be fixed
quietly.

## The dialect is verified, not guaranteed

The translator handles exactly the statements chord 1.12.0's store generates (plus pi-durable's document-address
migration). A chord release that generates a new construct makes this package throw `UnsupportedSqlError` rather than
mis-write. That is the [maintenance contract](../compatibility-and-maintenance/#the-maintenance-assumption), and it is
why the peer range is pinned to a tested one.

The same holds for SQL you write yourself: DDL passed through `exec` may work, but only the constructs chord emits have
a rule and a case behind them.

## One writer per store

A schema has one owner at a time. A second store is refused with `StoreInUseError`, because each keeps its last seq and
its id allocator in memory and they would hand out the same ids. This package does not make a Harness multi-writer.

- **Several agents or owners in one process:** open several *storages* on one store (`StoreStorage.open(store, owner,
  context)` from `@earendil-works/pi-durable/storage/store`).
- **A second process that only looks:** open it with `readOnly: true`.
- **Rolling deploys:** a new instance cannot open the store before the old one has closed it. Stop the old one first
  (`strategy: Recreate` in Kubernetes) and give the new one a `waitForOwnerMs`. A deploy that keeps the old instance
  until the new one is healthy waits for itself.

A process still running chord-postgres 0.6 or older does not know the owner lock and is not refused. Stop those first when
you upgrade.

## A direct connection or a session pool

The owner lock belongs to a Postgres session. A transaction pooler (PgBouncer with `pool_mode = transaction`, Neon's
`-pooler` host, Supabase's port 6543) moves clients between sessions and cannot be used. Connect directly or through a
pooler in session mode. The adapter detects the wrong kind once a transaction reaches another session, and stops before
it writes.

## The server encoding must be UTF-8

A database whose server encoding is not UTF-8 cannot be used: the `COLLATE "C"` order that chord depends on would not
match its code-point comparison. Postgres' default (`UTF8`) is fine, and opening a database with any other encoding fails
rather than running with a comparison order it cannot honour.

## `COLLATE "C"` is per column

It is set by the adapter's DDL. A column added to a chord store by something else — hand-written `ALTER TABLE`, a
migration of a host's own — will not have it, and text in that column will compare in the database's default collation.

## Text is UTF-8 byte order, or nothing

The corollary of the two points above: chord's `compareText` and `prefixUpperBound` assume code-point order, which
`COLLATE "C"` gives for UTF-8. A case-insensitive collation, or a locale one, would reorder rows and break a `prefix()`
range.

## Identifiers over 63 bytes are refused

Postgres truncates a longer identifier silently, which would merge two tables, so the adapter refuses it. A longer owner
name or table name fails at declaration: for pi-durable, `owner` is capped at 38 characters, because the longest name it
declares is `<owner>:entries:conversation`.

## Indexed text is limited to about 2,700 bytes

Postgres refuses an index entry larger than 2,704 bytes, and SQLite has no such limit. It applies to every column of a
table's key or index together: ids, document kinds and keys, and pi-durable's `requestId`. A longer value fails the
commit, and nothing is stored. Message texts and other payloads are not indexed and not affected.

## Nested `transaction` calls hang unless they use the handle

Calling the database from inside its own transaction rejects with `ClosedError` instead of queueing behind itself, which
is a deviation from the contract's description and a deliberate one — a clear error beats a hang. Nested work goes
through the transaction handle the callback is given.

## A lost connection is permanent for that database object

There is no transparent reconnect. After `ConnectionLostError` the object is done: close it and open a new one,
as in [Recovering from a lost connection](../recovery/). A
commit whose connection died may or may not have committed, and the store's in-memory id allocator would not know.

## `pg` is a peer of your process, not of this package

`pg` is a normal dependency here, but Node resolves one copy per process where it matters: if your host already installs
a different `pg` major, check it against this package's `dependencies` range. A `Pool` you pass in is your `pg`'s, and
the type guards are structural, so a mismatched major can compile and still behave differently.

## What is not here yet

- No migration tool of its own: the store's schema evolves through chord's `evolveTable`, and this package adds nothing
  on top of it.
- No connection pooling: one connection per open store. No read replicas.
- No listener/notification support, no logical replication hooks.
- No claim about Postgres 15 or older. The suites run on 16 through 19, so that range is what is tested; anything
  below it is unverified rather than forbidden.
