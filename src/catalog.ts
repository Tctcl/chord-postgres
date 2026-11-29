/**
 * Schema introspection: the primary key and column kinds of a table, read from the system catalogue once and cached.
 *
 * Two constructs need it. `INSERT OR REPLACE` needs a conflict target, which Postgres will not infer, and `json_each`
 * needs the column's type to build a typed array. Both are read *on the executor that is about to run the statement*:
 * inside a commit's transaction the store may have created the table a statement earlier, and uncommitted DDL is
 * visible only to its own connection.
 */
import type { ColumnKind, TableInfo } from './dialect.js'

/** A statement runner: whatever executor the catalogue is asked from. */
export type CatalogRunner = (sql: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>

/** Postgres type names, as `format_type` reports them, mapped to the kinds this adapter declares. */
function kindOf(pgType: string): ColumnKind {
  switch (pgType) {
    case 'text':
    case 'character varying':
    case 'character':
      return 'text'
    case 'bigint':
    case 'integer':
      return 'bigint'
    case 'smallint':
      return 'smallint'
    case 'double precision':
    case 'real':
      return 'double'
    case 'bytea':
      return 'bytea'
    default:
      // `numeric`, an enum, a domain…: no `inArray` can compare it without knowing more than this adapter does, and
      // the translator refuses those rather than guessing a cast.
      return 'other'
  }
}

/**
 * One row per column of `$1` in the current schema (none when it is not a table there), with the primary key's column
 * names on every row.
 */
const COLUMNS_QUERY = `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
	(SELECT string_agg(k.column_name, ',' ORDER BY k.ordinal_position)
		FROM information_schema.table_constraints tc
		JOIN information_schema.key_column_usage k
			ON k.constraint_name = tc.constraint_name AND k.constraint_schema = tc.constraint_schema
		WHERE tc.constraint_type = 'PRIMARY KEY'
			AND tc.table_schema = current_schema() AND tc.table_name = $1) AS key_columns
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
	WHERE n.nspname = current_schema() AND c.relname = $1 AND c.relkind IN ('r', 'p')
	ORDER BY a.attnum`

/**
 * The tables of one adapter's schema, described on demand.
 *
 * The cache is cleared after a translated `CREATE TABLE`/`ALTER TABLE` runs, because that is exactly what it caches.
 * (Clearing *before* the statement ran would be wrong: the entry is filled from the catalogue afterwards.)
 */
export class Catalog {
  readonly #cache = new Map<string, TableInfo>()

  /** Forgets everything: after a DDL statement, and when a connection is replaced. */
  clear(): void {
    this.#cache.clear()
  }

  /** The description of `table` in the current schema, `undefined` when it is not a table there. */
  async table(table: string, run: CatalogRunner): Promise<TableInfo | undefined> {
    const cached = this.#cache.get(table)
    if (cached !== undefined) return cached

    const rows = await run(COLUMNS_QUERY, [table])
    const first = rows[0]
    if (first === undefined) return undefined

    const columns = new Map<string, ColumnKind>()
    for (const row of rows) columns.set(String(row['name']), kindOf(String(row['type'])))
    const keyColumns = first['key_columns']
    const key = typeof keyColumns === 'string' ? keyColumns.split(',') : []
    const info: TableInfo = { key, columns }
    this.#cache.set(table, info)
    return info
  }
}
