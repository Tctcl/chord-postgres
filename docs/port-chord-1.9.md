# Port to chord 1.9.1

The third port: what moved between `@earendil-works/chord` 1.8.0 and 1.9.1 (and `@earendil-works/pi-durable`
1.8.0 → 1.9.1), what it cost here, and what a test would not have caught. The checklist is
[`port-chord-template.md`](port-chord-template.md); this note is its result.

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.9.1 |
| `@earendil-works/pi-durable` | 1.9.1 |
| Postgres | 16, 17, 18 and 19 (the CI matrix) |
| Node | 26.13.1 |

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | 0.3.0 |
| `@earendil-works/chord` before → after | 1.8.0 → 1.9.1 |
| `@earendil-works/pi-durable` before → after | 1.8.0 → 1.9.1 |
| Postgres versions tested | 16, 17, 18, 19 (CI) |
| construct table entries added / removed | none |
| conformance suite result (`test/conformance.test.ts`) | passing in CI on every Postgres version of the matrix |
| statement budget (`test/statement-budget.test.ts`) | unchanged |

## What moved

Measured by unpacking both tarballs and diffing `dist/`.

- **Byte-identical:** every SQL-emitting file the template lists (`store/sql.js`, `store/schema.js`,
  `store/engine.js`, `store/read-plan.js`, `store/table-writes.js`, `store/catalog.js`, `store/outbox.js`,
  `store/import.js`, `store/export.js`, `store/apply-batch.js`, `store/host-data.js`, `store/store.js`,
  `sqlite/migrations.js`), the seam `sqlite/database.d.ts`, and pi-durable's `dist/types.d.ts` and every
  `dist/storage/**/*.js`.
- **chord `store/applier.js` and `store/table.js`:** the column-type checks for keys and indexes were shared
  (`KEY_COLUMN_TYPES`, `INDEX_COLUMN_TYPES`), and the applier now checks a recorded index's columns by the index types,
  so a recorded `bool` index column is accepted the way a declared one already was. No SQL changed.
- **chord `store/adapter.js`:** a doc comment only (`~` left the documented owner alphabet).
- **pi-durable `storage/store/tables.d.ts`:** the schema types gained their value type parameter
  (`IntegerSchema<number>`); type-only, nothing here names them.
- **pi-durable outside storage** (`harness/`, `codemode/`, `tool-search/`) changed, which is the runtime's business and
  not this package's.

## What it cost

The version bump in `package.json`, `pnpm-workspace.yaml` and the smoke test, this note, and the compatibility table.
No source file changed.

## What would have been missed

Nothing this time: with the emitters byte-identical, the diff is the evidence, and the suite only confirms it. The one
behavioural change (a recorded `bool` index column) goes through the same DDL that a declared `bool` index already
used, which the dialect translates.
