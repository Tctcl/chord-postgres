# Port to chord `<version>`

Copy this file to `docs/port-chord-<version>.md` and fill it in. One per chord release — the point is that the next
port starts from evidence (what moved, what it cost, what would have been missed) instead of a fresh diff. The idea is
[gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres)'s `docs/port-1.5.md`.

The work itself:

1. **Diff the SQL emitters.** A change in these files is a change to this package:

   ```bash
   old=<old> new=<new> d=$(mktemp -d)
   for pkg in chord pi-durable; do for v in $old $new; do
     mkdir -p $d/$pkg-$v
     curl -fsS https://registry.npmjs.org/@earendil-works/$pkg/-/$pkg-$v.tgz | tar -xz -C $d/$pkg-$v
   done; done
   for file in store/sql.js store/schema.js store/engine.js store/read-plan.js store/table-writes.js \
               store/catalog.js store/outbox.js store/import.js store/export.js store/apply-batch.js \
               store/host-data.js store/store.js sqlite/migrations.js; do
     diff -u $d/chord-$old/package/dist/$file $d/chord-$new/package/dist/$file
   done
   ```

2. **Re-check the construct table.** Grep the new `dist/store/*.js` for every construct in
   [`dialect.md`](dialect.md). A new one is either translated (`src/dialect.ts` + `CONSTRUCTS` + a test) or refused; it
   is never left to chance.

3. **Diff the seam.** `dist/sqlite/database.d.ts` — a new method, or a new class of `SqliteValue`, means `src/database.ts`
   changes (`bind()` needs a case for a new value type).

4. **Diff pi-durable.** `dist/storage/store/*.js` and `dist/types.d.ts`, `Storage` above all. A break shows up as a type
   error in `src/pi-durable.ts`, which is written out method by method for exactly that reason. pi-durable broke
   `CommitResult` in a *patch* release (1.6.1) once already.

5. **Run the gates, then the artefact:**

   ```bash
   pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build
   DATABASE_URL=… pnpm smoke
   ```

6. **Bump the peer range** in `package.json` to the tested range, update the compatibility tables in the README and in `site/`, and
   record the result below.

## Record

| | |
| --- | --- |
| chord-postgres version released for this port | |
| `@earendil-works/chord` before → after | |
| `@earendil-works/pi-durable` before → after | |
| Postgres versions tested | |
| construct table entries added / removed | |
| conformance suite result (`test/conformance.test.ts`) | |
| statement budget (`test/statement-budget.test.ts`) | |

### What moved

<!-- Per file: byte-identical, or what changed and what it forced here. -->

### What it cost

<!-- Files touched, cases added, surprises. -->

### What would have been missed

<!-- The construct or seam that no test would have caught. This section is the one that pays off next time. -->
