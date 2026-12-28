---
title: Options
description: The connection, ownership and timeout options every entry point takes, plus pi-durable's owner.
sidebar:
  order: 3
---

Every entry point takes the same database options. `postgresStorage` adds `owner`; `openPostgresStore` adds `outbox`.

## Database options

| Option | Default | What it does |
| --- | --- | --- |
| `connection` | — | A `postgres://…` connection string. Exactly one of `connection` and `pool` is required. |
| `pool` | — | An existing node-postgres `Pool`. The adapter takes one connection from it and keeps it until `close`, so the pool needs room for one more. |
| `schema` | `"chord"` | The Postgres schema the store lives in. Created when missing; an existing one needs `USAGE` and `CREATE` for the role. A plain identifier (`[A-Za-z_][A-Za-z0-9_$]*`). |
| `waitForOwnerMs` | `0` | How long to wait for another store to let go of the schema before `StoreInUseError`. `0` refuses at once. |
| `readOnly` | `false` | Opens the store to look at it beside its owner: takes no ownership, and Postgres refuses every write. The store must exist. |
| `onConnectionLost` | — | Called once with the `ConnectionLostError` when the connection is lost, also while nothing is running. |
| `connectionTimeoutMs` | `10000` | How long opening the connection may take, with `connection`; `0` waits forever. A pool brings its own setting. |
| `statementTimeoutMs` | `30000` | Postgres' `statement_timeout` for this adapter's statements; `0` disables it. A hung commit should fail the store, not hang it. |

Validation happens once, at the door, before a connection is taken:

- neither `connection` nor `pool` → `TypeError`
- both → `TypeError`
- a `schema` that is not a plain identifier → `TypeError`, naming the value
- `statementTimeoutMs`, `waitForOwnerMs` or `connectionTimeoutMs` below 0, or not an integer → `RangeError`

## Store options

`PostgresStoreOptions` is the database's options plus:

| Option | What it does |
| --- | --- |
| `outbox` | `true` turns chord's outbox on, `false` turns it off; omitted, the store's persisted setting stays as it was. Passed straight to `openStore`'s third argument. |

`postgresBackend` and `postgresDatabase` do not take it: `outbox` belongs to `openStore`, so `postgresBackend` followed
by your own `openStore(backend, context, { outbox: true })` is the way to set it there.

## pi-durable's owner

`postgresStorage` takes the store options plus one:

| Option | What it does |
| --- | --- |
| `owner` | The name pi-durable's tables live under, as `"<owner>:<table>"`. pi-durable's rule for it is `[a-z0-9@/._~-]+`. The longest name it declares is `<owner>:entries:conversation`, so an owner longer than 38 characters exceeds Postgres' 63-byte identifier limit and is refused when the tables are declared. |

`owner` is not a schema. Several owners can share one store: open the store with `openPostgresStore` and call
pi-durable's `StoreStorage.open(store, owner, context)` once per owner.

## Database permissions

The adapter creates chord's tables, the `sqlite_master` view and its own `chord_postgres_adapter` table in the schema.
A role that may only work inside an existing schema does not need `CREATE` on the database. An admin can create the
schema and grant the role what it needs:

```sql
CREATE SCHEMA chord;
GRANT USAGE, CREATE ON SCHEMA chord TO my_app;
```

Or make the role the schema's owner instead:

```sql
CREATE SCHEMA chord AUTHORIZATION my_app;
```

`USAGE` and `CREATE` on the schema are enough: the role owns the objects it creates. The tables and the view belong to
the role that first opened the store, so a store created by one role cannot simply be opened by another: that role gets
a Postgres permission error until an admin changes the owner of the tables and the view. When the schema is missing and
the role may not create one, opening fails with an error that says to create it and grant `USAGE` and `CREATE` to the
role; the Postgres error is kept as `cause`. The default schema is `chord`; use your `schema` option's name instead.

## Session settings

The adapter sets up its one connection when it opens:

```sql
SET search_path TO "<schema>";
SET statement_timeout = <statementTimeoutMs>;
SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3;
SET tcp_user_timeout = 60000;
SET idle_session_timeout = 0;
SET default_transaction_read_only = on;  -- only with readOnly
```

`search_path` is what makes chord's unqualified table names land in the adapter's schema. The TCP timeouts let the server
notice within about a minute and a half that the owner's host is gone, and `idle_session_timeout` keeps a server-wide limit from
ending a quiet store.

A connection that came from your `pool` is destroyed on `close` instead of handed back, so none of this reaches your own
queries.

## TLS

TLS follows node-postgres: put `sslmode` in the connection string, or configure `ssl` on a `Pool` and pass that in when
you need your own certificate authority.

## Scaling

- One store per schema, and one owner per store. Run several agents in one store by opening several storages on it, or
  give each its own schema: schemas do not affect each other.
- One store uses one connection and runs one statement at a time, so budget one Postgres connection per open store.
- The default schema is `chord`, not `public`, so a store never shares a namespace with an application's tables.
