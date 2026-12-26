# Port to chord 1.12.0

The sixth port: what moved between `@earendil-works/chord` 1.11.0 and 1.12.0 (and `@earendil-works/pi-durable`
1.11.0 → 1.12.0), what it cost here, and what a test would not have caught. The checklist is
[`port-chord-template.md`](port-chord-template.md); this note is its result.

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.12.0 |
| `@earendil-works/pi-durable` | 1.12.0 |
| Postgres | 16.16, 17.11, 18.7 and 19.0 (`postgres:<major>-alpine`, run locally) |
| Node | 26.15.1 |

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | 0.6.0 |
| `@earendil-works/chord` before → after | 1.11.0 → 1.12.0 |
| `@earendil-works/pi-durable` before → after | 1.11.0 → 1.12.0 |
| Postgres versions tested | 16, 17, 18, 19; the package smoke test on 19 |
| construct table entries added / removed | none |
| conformance suite result (`test/conformance.test.ts`) | passing on all four Postgres versions |
| statement budget (`test/statement-budget.test.ts`) | unchanged |

## What moved

Measured by unpacking both tarballs and diffing `dist/` without the source maps.

- **Identical:** every SQL-emitting file the template lists except `store/store.js`; all of `sqlite/`, so the
  `sqlite/database.d.ts` seam and `sqlite/migrations.js`; and pi-durable's `dist/types.d.ts` and all of `dist/storage/`.
- **chord `store/store.js` and `store/store.d.ts`:** one reworded doc comment on `settled()`. No code changed.
- **chord modules the store imports:** `data/internal.js` lost `samePrincipal`, which nothing in the store used.
  `state/watchable.js` can report a source's first failure to a watcher that asks for it. `contracts/params.js` creates
  an error only when it throws it. None of them reaches SQL.
- **chord's exports:** `@earendil-works/chord/app`, `/app/files` and the workers component are gone, and what is left
  of `/workers/child` is now `/workers`. This package imports only the root, `/context` and `/sqlite`.
- **pi-durable outside storage** (`harness/`, `env/`, `tools/`): compaction requests, the shell tools' output and
  timeout messages, which is the runtime's business and not this package's.

The stored schema did not change: `store/schema.js` and pi-durable's storage migrations are the same as in 1.11.0.

## What it cost

The version bump in `package.json`, `pnpm-workspace.yaml` and the smoke test, this note, and the prose that names the
version. No source file changed.

## What would have been missed

Nothing in the store: its code is the same, so the diff is the evidence and the suite only confirms it. The removed chord
exports would not show up here either, because no suite imports them. An app that uses them has to change its own code
before it can move to 1.12; chord's changelog says what moved where.
