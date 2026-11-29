# Port to chord 1.7.0

A port note per chord release, as `docs/port-chord-<version>.md`. It records what moved, what it cost, and what would
have been missed — so the next port starts from evidence instead of a fresh diff. (The idea comes from
[gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres)'s `docs/port-1.5.md`, which is the most
useful artefact in this ecosystem.)

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.7.0 |
| `@earendil-works/pi-durable` | 1.7.0 |
| Postgres | 16 (local development) and 18 (the CI service) |
| Node | 26.13.1 |

This is the *first* port: the package was written against 1.7.0, so there is no previous release of it to move from.
What follows is the inventory a port starts from.

## The SQL surface, as of 1.7.0

Files that emit SQL, and whether they changed the dialect layer's work:

| File | SQL sites | Constructs it needed |
| --- | --- | --- |
| `store/sql.js` | 15 | `INSERT OR REPLACE`, `?`, `TEXT`/`INTEGER`/`REAL`, `STRICT`/`WITHOUT ROWID`, `json_each`, scalar `max`/`min`, `substr`/`\|\|` |
| `store/schema.js` | 13 | `PRAGMA encoding`, `pragma_encoding`, `STRICT`/`WITHOUT ROWID`, partial indexes |
| `store/read-plan.js` | 4 | `EXISTS`, `count(*)`, the probe, `CROSS JOIN … ON`, row-value comparison |
| `store/engine.js` | 24 | placeholders, `count(*)`-free plain DML over `chord_documents`/`chord_revisions` |
| `store/table-writes.js` | 8 | `ALTER TABLE … RENAME/ADD/DROP COLUMN` |
| `store/catalog.js` | 1 | `INSERT OR REPLACE` |
| `store/import.js` | 2 | `sqlite_master` (the "holds a store already" check) |
| `store/{store,outbox,apply-batch,export,host-data}.js` | 12 | plain DML, `SELECT DISTINCT` |
| `sqlite/migrations.js` | 2 | `INSERT OR IGNORE`, `CREATE TABLE IF NOT EXISTS … STRICT` |
| `store/adapter.js` (pi-durable's door) | — | re-uses the above through `TableSql` |
| `store/text.js` | — | not SQL: `compareText`/`prefixUpperBound` are what `COLLATE "C"` has to reproduce |

## What pi-durable 1.7.0 needed

Nothing. `StoreStorage` is a `Storage` over a chord store, so the only requirement was that the chord store work; the
five `storage/store/*.js` modules are byte-identical between 1.6.0 and 1.7.0.

Verified rather than assumed: pi-durable's own conformance suite, run through `postgresStorage` —
`createStorageConformance` from `@earendil-works/pi-durable/testing`, **33 cases, all passing** (`test/conformance.test.ts`).

## Deltas 1.6.0 → 1.7.0 that mattered

Measured by unpacking both tarballs and diffing `dist/`:

| File | Result | Consequence here |
| --- | --- | --- |
| `store/sql.js` | **byte-identical** | the dialect table was unchanged |
| `store/schema.js`, `engine.js`, `rows.js`, `text.js`, `table-writes.js`, `catalog.js`, `outbox.js`, `import.js`, `export.js`, `apply-batch.js`, `host-data.js` | byte-identical | — |
| `dist/sqlite/*` (`database.d.ts`, `node.js`, `cloudflare.js`, `migrations.js`) | byte-identical | the `SqliteDatabase` seam did not move |
| `store/backend.js`/`backend.d.ts` | doc comment only | `sqliteBackend(db)` is still the passthrough this package needs |
| `store/store.js` | 9 removed / 43 added | `openStore` resolves with `ChordStore`; nothing the adapter sees |
| `store/read-plan.js` | 72 removed / 235 added (slice 15, the read index) | **the file to watch**: it grew most, and it emits SQL (`EXISTS`, `count`, the probe, `CROSS JOIN … ON`) |
| `store/{read,live-query}.js`, `decoded-rows.js`, `read-index.js`, `shared-read.js` | changed / new | the query layer churns; the SQL generator does not |

The reading that matters for maintenance: **the seam (`SqliteDatabase`, and the SQL generator behind it) is currently the
most stable part of chord, and the read/query layer on top of it is where the churn is.** A dialect layer sits on the
stable part. Anything that hooked the query planner instead would be rebuilding itself every release.

## What to check on the next port

1. `diff -u` the two `dist/store/sql.js` and `dist/store/schema.js`: a change there is a change to this package.
2. Grep the new `dist/store/*.js` for the construct list in `docs/dialect.md`; anything new must be added or refused.
3. `diff` the new `dist/sqlite/database.d.ts`. If the seam gains a method or a class of value, `src/database.ts` changes
   — and `SqliteValue` gaining a type means `bind()` needs a case for it.
4. `diff` pi-durable's `dist/storage/store/*.js` and `dist/types.d.ts` (its `Storage` interface, and `CommitResult` in
   particular: it was tagged as a breaking change in a *patch* release, 1.6.1). A break there shows up as a type error in
   `src/pi-durable.ts`, which is why its `Storage` wrapper is written out method by method instead of proxied.
5. Run the gates: `pnpm typecheck && pnpm lint && pnpm test && pnpm build`, then the smoke test
   (`DATABASE_URL=… pnpm smoke`), then bump the peer range and record the result here.

## Record for 1.7.0

- Constructs added to the dialect layer for this release: all 18 in `docs/dialect.md` (the package did not exist before).
- Constructs removed: none.
- Constructs added to chord that this package does not handle: none found.
- Oddities worth remembering: `store/import.js` queries `sqlite_master` (answered with a compatibility view);
  `store/schema.js`'s metadata probe is the one statement whose *failure* is expected (answered from the catalogue, see
  `docs/dialect.md`); the `CROSS JOIN … ON` in `store/read-plan.js` is legal SQLite and illegal Postgres.
