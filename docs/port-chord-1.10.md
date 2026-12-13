# Port to chord 1.10.0

The fourth port: what moved between `@earendil-works/chord` 1.9.1 and 1.10.0 (and `@earendil-works/pi-durable`
1.9.1 → 1.10.0), what it cost here, and what a test would not have caught. The checklist is
[`port-chord-template.md`](port-chord-template.md); this note is its result.

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.10.0 |
| `@earendil-works/pi-durable` | 1.10.0 |
| Postgres | 16, 17, 18 and 19 (the CI matrix) |
| Node | 26.15.0 |

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | 0.4.0 |
| `@earendil-works/chord` before → after | 1.9.1 → 1.10.0 |
| `@earendil-works/pi-durable` before → after | 1.9.1 → 1.10.0 |
| Postgres versions tested | 16, 17, 18, 19 (CI) |
| construct table entries added / removed | none |
| conformance suite result (`test/conformance.test.ts`) | passing in CI on every Postgres version of the matrix |
| statement budget (`test/statement-budget.test.ts`) | unchanged |

## What moved

Measured by unpacking both tarballs and diffing `dist/`.

- **Byte-identical:** all of chord's `dist/store/` and `dist/sqlite/`, so every SQL-emitting file the template lists,
  the `sqlite/database.d.ts` seam and `sqlite/migrations.js`; and pi-durable's `dist/types.d.ts` and every
  `dist/storage/**` file.
- **chord `node/plugins/build.js`** and the new `node/plugins/published-exports.js`: the build plugin, which this package
  does not load. No SQL changed.
- **pi-durable outside storage** (`codemode/`, `harness/`, the new `harness/namespaces.js`, `index.d.ts`): pending tool
  namespaces and a tool checkpoint version bump, which is the runtime's business and not this package's.

## What it cost

The version bump in `package.json`, `pnpm-workspace.yaml` and the smoke test, this note, and the compatibility table.
No source file changed.

## What would have been missed

Nothing: with the store and storage directories byte-identical, the diff is the evidence, and the suite only confirms
it.
