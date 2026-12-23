# Port to chord 1.11.0

The fifth port: what moved between `@earendil-works/chord` 1.10.0 and 1.11.0 (and `@earendil-works/pi-durable`
1.10.0 → 1.11.0), what it cost here, and what a test would not have caught. The checklist is
[`port-chord-template.md`](port-chord-template.md); this note is its result.

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.11.0 |
| `@earendil-works/pi-durable` | 1.11.0 |
| Postgres | 16, 17, 18 and 19 (the CI matrix) |
| Node | 26.15.0 |

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | 0.5.0 |
| `@earendil-works/chord` before → after | 1.10.0 → 1.11.0 |
| `@earendil-works/pi-durable` before → after | 1.10.0 → 1.11.0 |
| Postgres versions tested | 16, 17, 18, 19 (CI) |
| construct table entries added / removed | none |
| conformance suite result (`test/conformance.test.ts`) | passing in CI on every Postgres version of the matrix |
| statement budget (`test/statement-budget.test.ts`) | unchanged |

## What moved

Measured by unpacking both tarballs and diffing `dist/`. The source map comment at the end of every file changed, so
the files are compared without it.

- **Identical:** `store/sql.js`, `store/read-plan.js`, `store/table-writes.js` and every other SQL-emitting file the
  template lists except `store/schema.js`; all of `sqlite/`, so the `sqlite/database.d.ts` seam and
  `sqlite/migrations.js`; and all of pi-durable's `dist/storage/`.
- **chord `store/schema.js`:** the store's own migrations gained entry 4 with no statements. Its number marks a store
  an app converted to a clean history, so that code of entry 3 refuses it.
- **chord `store/shared-read.js`:** a failed shared read keeps an inert copy of its error for later subscribers.
- **chord `store/live-query.js`:** an internal flag was renamed (`detached` to `ended`).
- **pi-durable `dist/types.d.ts`:** a doc comment. Its `harness/` and `codemode/` changed, which is the runtime's
  business and not this package's.

## What it cost

The version bump in `package.json`, `pnpm-workspace.yaml` and the smoke test, this note, and the compatibility table.
No source file changed.

## What would have been missed

Migration entry 4 is one-way: once chord 1.11 has opened a store, chord 1.10 refuses it. No suite here opens a store with
an older chord, so only the diff shows it. Back up the schema before upgrading if you may need to go back.
