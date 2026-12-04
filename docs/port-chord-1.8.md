# Port to chord 1.8.0

The second port: what moved between `@earendil-works/chord` 1.7.0 and 1.8.0 (and `@earendil-works/pi-durable`
1.7.0 → 1.8.0), what it cost here, and what a test would not have caught. The checklist is
[`port-chord-1.7.md`](port-chord-1.7.md#what-to-check-on-the-next-port); this note is its result.

## What this package is verified against

| | Version |
| --- | --- |
| `@earendil-works/chord` | 1.8.0 |
| `@earendil-works/pi-durable` | 1.8.0 |
| Postgres | 16, 17, 18 and 19 (local containers); CI runs the same matrix |
| Node | 26.13.1 |

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | 0.1.x (the port ships in the next release) |
| `@earendil-works/chord` before → after | 1.7.0 → 1.8.0 |
| `@earendil-works/pi-durable` before → after | 1.7.0 → 1.8.0 |
| Postgres versions tested | 16, 17, 18, 19 (local); the CI matrix runs the same |
| construct table entries added / removed | 5 added (`docs/dialect.md` 5, 6, 7, 8, 9), none removed; one refusal relaxed (a general `IN (SELECT …)`) |
| conformance suite result (`test/conformance.test.ts`) | **32 cases, all passing** (upstream removed its one lossless-lone-surrogate case) |
| statement budget (`test/statement-budget.test.ts`) | unchanged: 4 statements for a one-row commit, 8 for five rows, 4 for a read transaction |

## What moved

Measured by unpacking both tarballs and diffing `dist/`.

| File | Result | Consequence here |
| --- | --- | --- |
| `sqlite/database.d.ts`, `database.js` | a new `BOUND_LIMIT` constant only (`LIMIT +?`) | the `SqliteDatabase`/`SqliteExecutor` seam did not move; the constant is a string, not a method |
| `sqlite/{index,migrations,schema}.{js,d.ts}` | `index` re-exports `BOUND_LIMIT`; `migrations`, `schema` byte-identical | the store's schema and DDL are unchanged |
| `store/sql.js` | `LIMIT ?` → `LIMIT +?`; a new `getManyColumns` (`json_each(?) AS j` + `json_extract(j.value, '$[n]')` + `j.key`); `first()` with a literal `LIMIT 1`; `inArray`'s rendering moved into `inlineList` (same SQL) | **the file to watch** — three new constructs |
| `store/read-plan.js` | **the biggest change**: a page within a fixed key reads as arms (`WITH l<N>(value) AS MATERIALIZED (… json_each …) … UNION ALL … LIMIT +?`), a cursor leaves out the order columns the condition fixes, `paired` is new, and a probe keeps `LIMIT 1` | the arms' list CTE and its reads needed their own rules; everything else is SQL Postgres already runs |
| `store/cache-*.js`, `store/{window,ranged,ordered,interner}.js` | new files (cached tables, list windows) | only `cache-index.js` emits SQL, and it is `SELECT`/`WHERE` with `+"col" = ?` terms |
| `store/{engine,outbox,export,host-data}.js` | `LIMIT ?` → `LIMIT +?`; otherwise doc comments and encoding | no new construct |
| `store/{schema,catalog,import,apply-batch,table-writes,table-evolve,text}.js` | `schema`, `catalog`, `import`, `apply-batch`, `text` byte-identical; `table-writes` unchanged in SQL; `table-evolve` renames one helper | nothing to translate |
| `dist/store/table-migration.js`, `import-migration.js` | byte-identical | pi-durable's table evolution still runs through the reads and writes already covered |
| pi-durable `storage/store/migrations.js` | **new**: at every `StoreStorage.open`, a `SELECT … id IN (SELECT … WHERE namespace GLOB 'conversation:*' … AND kind GLOB '"*')` and `UPDATE chord_documents SET kind = ?, key = ?` | `GLOB` → `LIKE`, and a general `IN (SELECT …)` must pass through |
| pi-durable `storage/store/{tables,documents,storage}.js` | indexed strings stored as plain text (`kind`, `request_id`), `tasks`/`submissions` evolved to version 2, document addresses rewritten at open | no new SQL shape beyond the migration above; `evolveTable` reuses chord's existing DDL/DML |
| pi-durable `types.d.ts` | `Storage`'s doc comment only | `src/pi-durable.ts` compiles unchanged |
| pi-durable `testing/storage-conformance.js` | one case removed (`keeps indexed string identities lossless`, now impossible: strings must be well-formed) | the suite is 32 cases |
| pi-durable `FileSystem` (`flushDir`) | a breaking change | unrelated: this package implements `Storage`, not `FileSystem` |

## What it cost

Five rules in `src/dialect.ts`, each with its entry in `CONSTRUCTS` and a case in `src/dialect.test.ts`:

1. **`LIMIT +?` / `+"col" = ?`.** SQLite's unary plus is a no-op that keeps its planner from reading a limit or choosing a
   `where` column's index; Postgres has unary plus for numbers only, so `+"c"` on a text column is an error. A `+` that
   starts a term is dropped; a binary `+` (chord's `add` expression) stays.
2. **The list CTE of a paged read.** `l<N>(value) AS MATERIALIZED (SELECT value FROM json_each(?))` becomes the same CTE
   over `jsonb_array_elements_text(?::jsonb)`.
3. **The list reads of that CTE.** `x IN (SELECT value FROM l<N> WHERE value …)` casts each `value` to `x`'s kind:
   `::bigint`, `::smallint`, `::double precision`, or `COLLATE "C"` for text (the CTE's own column has no collation, and
   chord's order is code-point order).
4. **A cached table's read-back.** `SELECT j.key AS "~at", … FROM json_each(?) AS j JOIN … ON t.k =
   json_extract(j.value, '$[n]')` becomes `jsonb_array_elements(?::jsonb) WITH ORDINALITY AS j(value, ordinality)`, with
   `j.key` → `(j.ordinality - 1)` (SQLite counts from 0) and each element read `(j.value->>n)` and cast to the key
   column's kind.
5. **`GLOB` from pi-durable's migration.** `x GLOB 'pre*'` becomes `x LIKE 'pre%'`. A pattern with `?`, `[…]`, `%`, `_` or
   a backslash is refused: `LIKE` reads those differently, and `GLOB` patterns chord and pi-durable write are prefixes.

One refusal was relaxed rather than added: `IN (SELECT …)` that is not the `json_each` idiom used to be refused as
"a sub-select this adapter has not verified". pi-durable 1.8's store migration emits one, and a plain `IN (SELECT …)` is
SQL Postgres runs; the other rules and `assertNoResidue` still apply inside it, so `json_each` or `GLOB` surviving there
is still refused.

The suite needed two new Postgres cases in `test/store.test.ts`: the arms statement (a page within a listed key) and the
cached read-back. The object layer that opens them (`self.list`, `self.cache`) is chord's, not the store surface, so the
cases run chord 1.8.0's exact statements through the adapter; the dialect suite also has a case per rule.

## What would have been missed

- **The GLOB migration runs on every open, on every copy.** `StoreStorage.open` calls it unconditionally; only the
  conformance suite's first test reached it, and nothing else in the package would have. An empty `chord_documents` makes
  it cheap, so it does not move the statement budget of a commit.
- **`j.key` is 0-based.** `WITH ORDINALITY` counts from 1. Off by one, every cached row would be stored at the wrong
  array position, and a test that only compares values (not their positions) would pass.
- **Text list values in the arms need `COLLATE "C"`.** The CTE's `value` is `text` with the database default collation;
  on a server whose default is not C, a range narrowing of an `inArray` list would quietly include or drop rows. The
  dialect test asserts the text, because the C-locale-looking default of an Alpine test container cannot show the
  difference.
- **The unary plus is easy to miss because it is a no-op in SQLite and *almost* one in Postgres.** It fails only on
  non-numeric terms (a text `where` column), which is exactly the shape the cache index emits.
