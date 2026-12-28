# chord-postgres

Docs: https://tctcl.de/packages/chord-postgres/

**PostgreSQL as chord's store.** `@earendil-works/chord` runs its store on any `SqliteDatabase` — five async SQL methods
plus `transaction` and `close`, which is how its Cloudflare Durable Object backend plugs in. This package supplies that
interface over [node-postgres](https://node-postgres.com), in one contained SQL dialect layer. On top of it:

- **chord apps** get their declared tables, the documents engine, the outbox and `export`/`import` on Postgres;
- **pi-durable** gets a `Storage` in one call (`chord-postgres/pi-durable`), because `@earendil-works/pi-durable`'s own
  `StoreStorage` is a `Storage` over a chord store — nothing in pi-durable changes.

```ts
import { postgresStorage } from 'chord-postgres/pi-durable'
import { Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
```

That is the whole pi-durable setup. `storage.close(context)` (which `harness.close(context)` calls) closes the store and
the connection with it.

```bash
pnpm add chord-postgres @earendil-works/chord @earendil-works/pi-durable
# npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

## Why this shape

chord's store speaks SQLite's dialect through a small executor interface. Two things follow, and they decide the design:

1. **The seam is SQL, so there is a dialect layer.** [`src/dialect.ts`](src/dialect.ts) translates the exact statements
   chord 1.8.0 generates: placeholders, `INSERT OR REPLACE`, `json_each` (the `inArray` idiom, a cached table's
   read-back, a paged read's list CTE), the unary `+` on a bound limit and on a `where` term, scalar `max`/`min`,
   `CROSS JOIN … ON`, `GLOB`, `STRICT`, `WITHOUT ROWID`, the type names, `PRAGMA encoding`, `sqlite_master`. Every
   construct is listed in [`docs/dialect.md`](docs/dialect.md), and **anything the translator does not recognise throws**
   instead of being sent to Postgres. A mis-translated statement writes the wrong row; a refused one fails a test.
2. **The contract is a queue, so everything is serialised.** chord's `SqliteDatabase` documentation requires an adapter
   to "queue unrelated operations and other transactions until the transaction finishes", because the store hands out
   raw reads and advances its in-memory `lastSeq` only after `COMMIT`. SQLite serialises everything on one connection;
   this adapter does it with one connection and a queue, like chord's own Cloudflare adapter. That connection also holds
   an advisory lock on the schema, so a second store is refused.

Neither decision needed a chord change, and `StoreStorage` needed none of its own code ported.

### Why `pg`

`pg` (node-postgres) is the standard Node driver for Postgres: maintained, the sink for most of the ecosystem's tooling,
and the one the comparable projects in this space use. The alternative, `postgres` (porsager), is smaller and faster but
ships its own type-mapping conventions; `pg`'s per-query `types` hook is what lets this adapter turn Postgres' `int8`
into a JavaScript number **without** patching a global type parser in the host process. It is the package's only
dependency.

## API

Every export, and what it is for.

### `chord-postgres`

| Export | What it is |
| --- | --- |
| `postgresDatabase(options)` | Opens the schema and returns a `PostgresDatabase`: chord's `SqliteDatabase` over a node-postgres pool. |
| `postgresBackend(options)` | `sqliteBackend(await postgresDatabase(options))` — what `openStore`/`importStore` take. |
| `openPostgresStore(options, context)` | Publishes a chord store on Postgres: the database, the backend, `openStore`. Resolves with chord's `ChordStore`. |
| `PostgresDatabase` | The class behind `postgresDatabase`. `schema` is the Postgres schema; `close()` ends the connection and lets go of the schema (a pool it came from is left open). |
| `PostgresDatabaseOptions`, `PostgresStoreOptions`, `PostgresStore` | The option and return types (`PostgresStore` is `Awaited<ReturnType<typeof openStore>>`, so it follows chord). |
| `DEFAULT_SCHEMA`, `DEFAULT_STATEMENT_TIMEOUT_MS`, `DEFAULT_CONNECTION_TIMEOUT_MS` | `"chord"`, `30000` and `10000`. |
| `StoreInUseError` | Another store has the schema open for writing. |
| `ConnectionLostError` | The connection died; this database object is unusable for good. Carries the driver error as `cause`. |
| `ClosedError` | The database or a transaction handle was already closed, or a statement was issued on the database inside its own transaction. |
| `SchemaTooNewError` | The schema holds a newer version of this adapter's own objects. `found` and `supported` say which. |
| `UnsupportedSqlError` | The dialect layer refused a statement. `sql` is the statement, and the message carries it too. |
| `CONSTRUCTS` | The table of translated constructs, as data (the same list as `docs/dialect.md`). |
| `ColumnKind`, `TableInfo` | What the catalogue reports about a table: the column kinds the translator reasons about. |
| `isConnectionLoss(error)` | Whether an error is the connection going away rather than the statement being wrong — the predicate behind the latch. |

### `chord-postgres/pi-durable`

| Export | What it is |
| --- | --- |
| `postgresStorage(options, context)` | Opens the store, claims the owner's tables in it, and returns a pi-durable `Storage` over `StoreStorage`. |
| `PostgresStorage` | That `Storage`, plus its `store` (the chord store) — and its `close` closes the store too. |
| `PostgresStorageOptions` | The store options plus `owner`. |

## chord setup

`postgresDatabase` returns a chord `SqliteDatabase`; `postgresBackend` wraps it for `openStore`/`importStore`; and
`openPostgresStore` does both and calls `openStore`:

```ts
import { postgresBackend, openPostgresStore } from 'chord-postgres'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openStore, defineTable, int, str } from '@earendil-works/chord'

// the common case: a store, closed once, owning its pool
const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)

// or wire chord yourself
const store2 = await openStore(await postgresBackend({ connection: process.env.DATABASE_URL }), context)
```

`openStore` and `importStore` close the backend they are given, so a store opened this way owns its pool: `store.close`
is all there is to do.

## Options

Every entry point takes the same database options:

| Option | Default | What it does |
| --- | --- | --- |
| `connection` | — | A `postgres://…` connection string. Exactly one of `connection` and `pool` is required. |
| `pool` | — | An existing node-postgres `Pool`. The adapter takes one connection from it and keeps it until `close`. |
| `schema` | `"chord"` | The Postgres schema the store lives in. Created when missing. A plain identifier (`[A-Za-z_][A-Za-z0-9_$]*`). |
| `waitForOwnerMs` | `0` | How long to wait for another store to let go of the schema before `StoreInUseError`. |
| `readOnly` | `false` | Opens the store beside its owner, to look at it: no ownership, and Postgres refuses every write. |
| `onConnectionLost` | — | Called once with the `ConnectionLostError` when the connection is lost. |
| `connectionTimeoutMs` | `10000` | How long opening the connection may take, with `connection`. |
| `statementTimeoutMs` | `30000` | Postgres' `statement_timeout` for this adapter's statements; `0` disables it. A hung commit should fail the store, not hang it. |

`postgresStorage` adds one:

| Option | What it does |
| --- | --- |
| `owner` | The name pi-durable's tables live under, as `"<owner>:<table>"`. pi-durable's rule for it is `[a-z0-9@/._~-]+`. The longest name it declares is `<owner>:entries:conversation`, so an owner longer than 38 characters exceeds Postgres' 63-byte identifier limit and is refused when the tables are declared. |

### Session settings

The adapter holds one connection from open to close and sets `search_path`, `statement_timeout`, TCP keepalives and
`idle_session_timeout` on it. A connection from your own `pool` is destroyed on `close`, so none of that reaches your
queries.

## What SQLite gives chord, and what Postgres has to be told

The full table is in [`docs/dialect.md`](docs/dialect.md); these are the ones with visible consequences.

| SQLite | Here | Why it matters |
| --- | --- | --- |
| `TEXT` compares by byte order | `text COLLATE "C"` | chord compares text by code point (`compareText`) and turns a `prefix()` into a range (`prefixUpperBound`). A locale collation would reorder rows and break prefix ranges. |
| `INTEGER` is 64-bit | `bigint` | chord's `int` is a safe integer; the ±2^53−1 `CHECK` is kept. Postgres' `int8` comes back as a *string* by default — the adapter parses it per query, so a value JavaScript cannot hold exactly throws rather than losing digits. |
| `REAL` is 8 bytes | `double precision` | Postgres' `REAL` is 4 bytes and would drop digits from `num` columns. |
| `bool` is `0`/`1` | `bigint` + `CHECK (c IN (0, 1))` | chord reads `value === 1`; a Postgres `boolean` would come back as `true`. |
| `json(...)` columns are `TEXT` | `text`, unchanged | chord serialises and parses the JSON itself; a `jsonb` column would return a parsed object and break the codec. |
| `INSERT OR REPLACE` | `INSERT … ON CONFLICT (key) DO UPDATE` | Postgres will not infer a conflict target, so the primary key is read from the catalogue, once per table. |
| `IN (SELECT value FROM json_each(?))` | `= ANY(?::T[])` | The array's type comes from the column, not from the values: comparing a `bigint` column to `text[]` is an error, and comparing both as text would compare formatted numbers. |
| scalar `max(a, b)` is `NULL` if any argument is | `CASE WHEN … IS NULL … ELSE GREATEST(a, b) END` | Postgres' `GREATEST` ignores `NULL`s, which would turn a cleared value into a value. |
| `PRAGMA encoding` | `SELECT 'UTF-8' AS encoding` | Postgres stores valid UTF-8 or rejects the value. |
| `sqlite_master` | a view of the same name over `pg_catalog` | chord's import asks it whether the store exists yet. |
| DDL inside a transaction | unchanged | Postgres DDL is transactional, so `evolveTable`'s migrations commit or roll back with their commit. |

Also worth knowing:

- **Identifiers are limited to 63 bytes.** Postgres truncates a longer one *silently*, which would merge two tables, so
  the adapter refuses it. chord's SQL names are `"<owner>:<table>"` and index names add `":<index>"`.
- **A failed statement aborts its transaction.** SQLite leaves the transaction usable; Postgres does not. chord's store
  tolerates exactly one failure — the probe for its own schema — and the adapter answers that probe from the catalogue
  instead of letting it fail. Nothing else in the store relies on the difference.

## Fail closed

A lost connection is permanent for the database object that lost it. Every later call rejects with `ConnectionLostError`
until you close it and open a new one. This is deliberate: a commit whose connection died may or may not have
committed, and the store's in-memory id allocator only learns the new `next_id` from the reply that never arrived — so a
transparent reconnect could hand out an id a lost transaction already used. This adapter latches instead.

The adapter notices a lost connection when a statement fails with a connection-class error (SQLSTATE `08xxx`, `57P0x`) or
a socket errno, and when the connection dies while nothing runs on it. `close()` always
works, which is how you recover.

`test/fail-closed.test.ts` kills the adapter's own backend with `pg_terminate_backend` and proves the latch.

## Transactions

`transaction(callback)` runs the callback in one Postgres transaction and holds the adapter's queue for its whole life.
`BEGIN` and the writer lock are one round trip:

```sql
BEGIN; SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('chord-postgres:<schema>', 0));
```

The advisory lock is what SQLite's `BEGIN IMMEDIATE` gives chord for free: one writer at a time over this schema, so a
check-then-write cannot interleave with the commit of a process from before the owner lock. When the callback rejects, the
transaction is rolled back and that same error is rethrown; if the rollback fails as well, the rejection is an
`AggregateError`, as the contract requires.

Two deviations from chord's SQLite adapters, both deliberate:

- **Calling the database from inside its own transaction rejects** (`ClosedError`, "use the transaction handle it
  passed") instead of queueing behind itself for ever. The contract describes the wait; a clear error is better than a
  hang. "Inside" means the callback's own async context (`AsyncLocalStorage`), not the whole database object: a read
  another async context issues while a transaction is open — a second request, a poll, another `Session` operation — is
  not inside it, and waits on the queue until the commit, which is what the contract asks for.
- **A transaction handle is invalid after its callback settles**, exactly as the contract requires.

## What it costs

Measured on `test/statement-budget.test.ts` against Postgres 18 on localhost:

| Operation | Statements |
| --- | --- |
| chord store commit, 1 row | **4** (`BEGIN`+lock, `INSERT … ON CONFLICT`, `UPDATE chord_meta`, `COMMIT`) |
| chord store commit, 5 rows | **8** (the same 3 + one per row) |
| `readTransaction` with two reads | **4** (`BEGIN`+lock, two reads, `COMMIT`) |
| pi-durable `commit()` of one entry (checks included) | **7–8** |
| pi-durable `commit()` of five entries | **18** |

The overhead is flat: three statements per transaction plus one per row written. Nothing asks the catalogue per
statement, and no statement hides behind a savepoint.

## Limitations

- **The store's SQL dialect is verified, not guaranteed.** The translator handles exactly the statements chord 1.12.0's
  store generates (plus pi-durable's document-address migration); a chord release that generates a new construct
  makes this package throw rather than mis-write. That is the maintenance contract, below.
- **One writer per store.** A second store on the same schema is refused with `StoreInUseError`. Open several *storages*
  on one store (`StoreStorage.open(store, owner, context)`), or look on from another process with `readOnly`.
- **No transaction pooler.** The ownership is a session lock, so connect directly or through a pooler in session mode.
- **Text is UTF-8 byte order, or nothing.** A database whose server encoding is not UTF-8 cannot be used: the `COLLATE
  "C"` order that chord depends on would not match its code-point comparison. Postgres' default (`UTF8`) is fine.
- **`COLLATE "C"` is per column** and set by the adapter's DDL; a column added to a chord store by something else will not
  have it.
- **Identifiers over 63 bytes are refused** (see above) — a longer owner name or table name fails at declaration.
- **Nested `transaction` calls hang** unless they go through the handle, as the contract documents (the adapter rejects
  the database-level form, see above).
- **`pg` is a peer of your process, not of this package.** If your host already installs a different `pg` major, check it
  against this package's `dependencies` range.

## Compatibility

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| 0.6.x | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |

Every pull request runs the suites against Postgres 16, 17, 18 and 19 (`postgres:<major>-alpine`); the full pipeline,
including the package smoke test, runs on 19. pi-durable's peer
dependency is optional: the root entry needs only chord. The subpath `chord-postgres/pi-durable` needs
pi-durable, and it imports `@earendil-works/pi-durable/storage/store`, which exists in 1.12.0. The peer range is the
version the suite was run against: 1.12.0's port is [`docs/port-chord-1.12.md`](docs/port-chord-1.12.md).

## Maintenance

chord's SQL generator is the stable part of the package — `dist/store/sql.js` changed in 1.8.0 (a bound limit's unary
plus, the cached read-back, the paged read's arms) and was byte-identical again in 1.9.1, 1.10.0, 1.11.0 and 1.12.0, and each port re-verified it — and chord is young (25 releases in its
first twelve weeks), so this package pins the versions it was tested against (`~1.12.0`, a tested range) rather than
claiming a wide one.

**The assumption this package is maintained on:** the store's SQL generator is re-verified on every chord release, and
`docs/port-chord-<version>.md` records what changed. The check is a diff of chord's SQL-emitting files plus the suite:

```bash
# 1. what changed in the SQL emitters
npm pack @earendil-works/chord@<version> --pack-destination /tmp
diff -u <old>/package/dist/store/sql.js <new>/package/dist/store/sql.js
diff -u <old>/package/dist/store/schema.js <new>/package/dist/store/schema.js

# 2. every construct still translates, and every suite still passes
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

If a construct moved, the translator throws with the statement in the error, the construct goes into
[`docs/dialect.md`](docs/dialect.md), and a new `docs/port-chord-*.md` records it. pi-durable releases are checked the same
way (`StoreStorage`'s `Storage` interface was unchanged across 1.7.0 → 1.12.0, while its migration gained a `GLOB` in 1.8.0).

## Credits

- The store, its SQL and `StoreStorage` are [`@earendil-works/chord`](https://www.npmjs.com/package/@earendil-works/chord)
  and [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (MIT, © 2026 Earendil Inc.);
  this package depends on them and ships none of their code.
- The queue-holding transaction shape mirrors chord's own `sqlite/cloudflare.ts`.
- The fail-closed latch, the newer-schema refusal, the connection-kill test and the statement budget follow
  [gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres) and
  [tri2820/pi-durable-postgres](https://github.com/tri2820/pi-durable-postgres) (MIT), which solved these problems at the
  pi-durable `Storage` layer first. No code is copied from them; the ideas are theirs.
- Postgres access is [`pg`](https://www.npmjs.com/package/pg) (MIT).

## License

MIT. See [LICENSE](LICENSE).
