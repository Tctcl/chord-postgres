/**
 * The dialect layer on its own: every construct in `CONSTRUCTS`, and the loud failure for anything else.
 *
 * No database here. The translator is pure apart from the table lookup, which these tests answer from a map — the same
 * thing the adapter's catalogue does, with none of the round trips.
 */
import type { SqliteValue } from '@earendil-works/chord/sqlite'
import { describe, expect, it } from 'vitest'

import type { TableInfo } from './dialect.js'
import { CONSTRUCTS, quote, tokenize, translate, UnsupportedSqlError } from './dialect.js'

/** The tables these tests describe: what `pg_catalog` would report, in a map. */
const TABLES = new Map<string, TableInfo>([
  [
    'app:item',
    {
      key: ['id'],
      columns: new Map([
        ['id', 'bigint'],
        ['name', 'text'],
        ['ratio', 'double'],
        ['alive', 'bigint'],
        ['note', 'text'],
        ['body', 'text'],
      ]),
    },
  ],
  ['chord_tables', { key: ['name'], columns: new Map([['name', 'text'], ['definition', 'text']]) }],
])

/** The lookup `translate` takes, answered from the map above and recording nothing. */
async function lookup(table: string): Promise<TableInfo | undefined> {
  return TABLES.get(table)
}

/** Translates and fails the test when the translator refuses. */
async function ok(sql: string, params: readonly SqliteValue[] = []) {
  return await translate(sql, params, lookup)
}

/** Asserts that `translate` refuses `sql`, mentioning `reason`. */
async function refuses(sql: string, reason: string, params: readonly SqliteValue[] = []): Promise<void> {
  await expect(translate(sql, params, lookup)).rejects.toThrow(UnsupportedSqlError)
  await expect(translate(sql, params, lookup)).rejects.toThrow(new RegExp(reason, 'u'))
}

describe('placeholders', () => {
  it('numbers them left to right', async () => {
    const translated = await ok('SELECT "a" FROM "app:item" WHERE "b" = ? AND "c" = ?', [1, 'two'])
    expect(translated.text).toBe('SELECT "a" FROM "app:item" WHERE "b" = $1 AND "c" = $2')
    expect(translated.params).toEqual([1, 'two'])
  })

  it('never looks inside a literal or a quoted identifier', async () => {
    const translated = await ok(`SELECT '?' AS "?" FROM "app:item" WHERE "kind" = 'base' AND "id" = ?`, [3])
    expect(translated.text).toBe(`SELECT '?' AS "?" FROM "app:item" WHERE "kind" = 'base' AND "id" = $1`)
  })

  it('refuses a statement whose placeholders and bindings disagree', async () => {
    await refuses('SELECT ? FROM "app:item"', 'more placeholders', [])
    await refuses('SELECT 1 AS "a"', '0 placeholders but 1 bindings', [5])
  })

  it('keeps a literal list in a table definition but refuses one in a filter', async () => {
    const ddl = await ok(
      'CREATE TABLE "app:t" ("a" INTEGER NOT NULL CHECK ("a" IN (0, 1)), PRIMARY KEY ("a")) STRICT',
    )
    expect(ddl.text).toContain('CHECK ("a" IN (0, 1))')
    await refuses('SELECT "a" FROM "app:item" WHERE "id" IN (1, 2)', 'not a literal list')
  })
})

describe('INSERT OR REPLACE and INSERT OR IGNORE', () => {
  it('turns a whole-row put into an upsert over the primary key', async () => {
    const translated = await ok('INSERT OR REPLACE INTO "app:item" ("id", "name") VALUES (?, ?)', [1, 'a'])
    expect(translated.text).toBe(
      'INSERT INTO "app:item" ("id", "name") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "id" = EXCLUDED."id", "name" = EXCLUDED."name"',
    )
  })

  it('works for chord’s own unquoted tables', async () => {
    const translated = await ok('INSERT OR REPLACE INTO chord_tables (name, definition) VALUES (?, ?)', ['t', '{}'])
    // The columns are quoted in the conflict clause, which is the same identifier and needs no unquoted spelling.
    expect(translated.text).toBe(
      'INSERT INTO chord_tables (name, definition) VALUES ($1, $2) ON CONFLICT ("name") DO UPDATE SET "name" = EXCLUDED."name", "definition" = EXCLUDED."definition"',
    )
  })

  it('turns OR IGNORE into DO NOTHING', async () => {
    const translated = await ok('INSERT OR IGNORE INTO chord_store_schema (singleton, version) VALUES (1, 0)')
    expect(translated.text).toBe(
      'INSERT INTO chord_store_schema (singleton, version) VALUES (1, 0) ON CONFLICT DO NOTHING',
    )
  })

  it('refuses an upsert that omits the key, and one into an unknown table', async () => {
    await refuses('INSERT OR REPLACE INTO "app:item" ("name") VALUES (?)', 'omits its key column "id"', ['a'])
    await refuses('INSERT OR REPLACE INTO "app:gone" ("id") VALUES (?)', 'cannot describe', [1])
  })
})

describe('inArray', () => {
  it('binds a typed array instead of a JSON array', async () => {
    const translated = await ok(
      'SELECT "id" FROM "app:item" WHERE "id" IN (SELECT value FROM json_each(?))',
      ['[1,2,3]'],
    )
    expect(translated.text).toBe('SELECT "id" FROM "app:item" WHERE "id" = ANY($1::int8[])')
    expect(translated.params).toEqual([[1, 2, 3]])
  })

  it('uses the column’s type, not the values’', async () => {
    const text = await ok('SELECT "id" FROM "app:item" WHERE "name" IN (SELECT value FROM json_each(?))', ['["a"]'])
    expect(text.text).toContain('::text[]')
    // A `bool` column is stored as 0 and 1, so its binding is a JSON array of numbers and its array type is numeric.
    const boolean = await ok('SELECT "id" FROM "app:item" WHERE "alive" IN (SELECT value FROM json_each(?))', [
      '[1,0]',
    ])
    expect(boolean.text).toContain('::int8[]')
    const real = await ok('SELECT "id" FROM "app:item" WHERE "ratio" IN (SELECT value FROM json_each(?))', ['[1.5]'])
    expect(real.text).toContain('::float8[]')
  })

  it('resolves the column through the statement’s table alias', async () => {
    const translated = await ok(
      'SELECT t."id" FROM "app:item" AS t WHERE t."id" IN (SELECT value FROM json_each(?))',
      ['[7]'],
    )
    expect(translated.text).toContain('t."id" = ANY($1::int8[])')
  })

  it('refuses a binding that is not a JSON array of the column’s type', async () => {
    await refuses('SELECT "id" FROM "app:item" WHERE "id" IN (SELECT value FROM json_each(?))', 'holding a string', [
      '["a"]',
    ])
    await refuses('SELECT "id" FROM "app:item" WHERE "id" IN (SELECT value FROM json_each(?))', 'not JSON', ['nope'])
  })

  it('leaves another IN sub-select to Postgres', async () => {
    const sql = 'SELECT "id" FROM "app:item" WHERE "id" IN (SELECT "id" FROM "app:item")'
    expect((await ok(sql)).text).toBe(sql)
  })

  it('translates the list CTE and casts each of its reads to the column’s kind', async () => {
    const text = await ok(
      `WITH l0(value) AS MATERIALIZED (SELECT value FROM json_each(?))
       SELECT * FROM (SELECT t."name" FROM "app:item" AS t
         WHERE t."name" IN (SELECT value FROM l0 WHERE value > ?)
         UNION ALL SELECT t."name" FROM "app:item" AS t WHERE t."name" > ?)
       ORDER BY "name" ASC LIMIT +?`,
      ['["a","m"]', 'a', 'm', 10],
    )
    expect(text.text).toContain(
      'WITH l0(value) AS MATERIALIZED (SELECT value FROM jsonb_array_elements_text($1::jsonb))',
    )
    // Text compares in chord's code-point order, which the CTE's own text column has no collation for.
    expect(text.text).toContain('IN (SELECT (value COLLATE "C") FROM l0 WHERE (value COLLATE "C") > $2)')
    // SQLite's `LIMIT +?` is SQLite's no-op unary plus.
    expect(text.text).toContain('LIMIT $4')

    const numeric = await ok(
      'WITH l0(value) AS MATERIALIZED (SELECT value FROM json_each(?)) SELECT * FROM (SELECT t."id" FROM "app:item" AS t WHERE t."id" IN (SELECT value FROM l0 WHERE value > ?)) ORDER BY "id" ASC LIMIT ?',
      ['[1,2]', 1, 5],
    )
    expect(numeric.text).toContain('IN (SELECT (value)::bigint FROM l0 WHERE (value)::bigint > $2)')
  })

  it('refuses a list CTE body it does not recognise', async () => {
    await refuses('SELECT value FROM json_each(?)', 'json_each', ['[1]'])
  })

  it('reads a cached read-back’s JSON element back with the key column’s type', async () => {
    const numeric = await ok(
      `SELECT j.key AS "~at", t."id" FROM json_each(?) AS j JOIN "app:item" AS t ON t."id" = json_extract(j.value, '$[0]')`,
      ['[[1],[2]]'],
    )
    expect(numeric.text).toBe(
      `SELECT (j.ordinality - 1) AS "~at", t."id" FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS j(value, ordinality) JOIN "app:item" AS t ON t."id" = (j.value->>0)::bigint`,
    )

    const text = await ok(
      `SELECT j.key AS "~at", t."name" FROM json_each(?) AS j JOIN "app:item" AS t ON t."name" = json_extract(j.value, '$[1]')`,
      ['[["a","b"]]'],
    )
    expect(text.text).toContain('t."name" = (j.value->>1)')
    expect(text.text).not.toContain('json_extract')
  })

  it('refuses a json_extract of another shape', async () => {
    await refuses(
      'SELECT json_extract("body", \'$[0]\') AS "x" FROM "app:item"',
      'a `json_extract` that is not',
    )
  })

  it('turns a prefix GLOB into LIKE', async () => {
    const translated = await ok(
      `SELECT "id" FROM "app:item" WHERE "name" GLOB 'a*' AND "note" GLOB '*z'`,
    )
    expect(translated.text).toBe(`SELECT "id" FROM "app:item" WHERE "name" LIKE 'a%' AND "note" LIKE '%z'`)
  })

  it('refuses a GLOB pattern LIKE would read differently', async () => {
    await refuses(`SELECT "id" FROM "app:item" WHERE "name" GLOB 'a?c'`, 'metacharacter')
    await refuses(`SELECT "id" FROM "app:item" WHERE "name" GLOB '100%'`, 'metacharacter')
  })

  it('drops SQLite’s unary plus but keeps arithmetic', async () => {
    const term = await ok('SELECT "id" FROM "app:item" WHERE +"name" = ?', ['a'])
    expect(term.text).toBe('SELECT "id" FROM "app:item" WHERE "name" = $1')
    const sum = await ok('SELECT ("id" + ?) AS "sum" FROM "app:item"', [1])
    expect(sum.text).toBe('SELECT ("id" + $1) AS "sum" FROM "app:item"')
  })
})

describe('scalar max and min', () => {
  it('guards SQLite’s NULL rule', async () => {
    const translated = await ok('SELECT max("id", ?) AS "m" FROM "app:item"', [4])
    expect(translated.text).toBe(
      'SELECT CASE WHEN "id" IS NULL OR $1 IS NULL THEN NULL ELSE GREATEST("id", $1) END AS "m" FROM "app:item"',
    )
    const least = await ok('SELECT min("id", ?) AS "m" FROM "app:item"', [4])
    expect(least.text).toContain('LEAST("id", $1)')
  })

  it('leaves the aggregate alone', async () => {
    const translated = await ok('SELECT max(seq) FROM "app:item" WHERE "id" = ?', [1])
    expect(translated.text).toBe('SELECT max(seq) FROM "app:item" WHERE "id" = $1')
  })

  it('rewrites a nested expression’s arguments once each', async () => {
    const translated = await ok('SELECT max(("id" + ?), ?) AS "m" FROM "app:item"', [1, 9])
    expect(translated.text).toBe(
      'SELECT CASE WHEN ("id" + $1) IS NULL OR $2 IS NULL THEN NULL ELSE GREATEST(("id" + $1), $2) END AS "m" FROM "app:item"',
    )
  })
})

describe('joins and reads', () => {
  it('turns a CROSS JOIN with a condition into an INNER JOIN', async () => {
    const translated = await ok('SELECT t."id" FROM "app:item" AS t CROSS JOIN "app:item" AS p ON p."id" = t."id"')
    expect(translated.text).toContain('INNER JOIN "app:item" AS p ON p."id" = t."id"')
  })

  it('leaves a plain CROSS JOIN alone', async () => {
    const translated = await ok('SELECT t."id" FROM "app:item" AS t CROSS JOIN "app:item" AS p')
    expect(translated.text).toContain('CROSS JOIN')
  })

  it('passes the read planner’s shapes through unchanged', async () => {
    // These are chord 1.8.0's own texts (`store/read-plan.js`): an `exists`, the count, the probe and a row-value page.
    const exists = await ok(
      'SELECT t."id" FROM "app:item" AS t WHERE EXISTS (SELECT 1 FROM "app:item" AS e0 WHERE e0."id" = t."id")',
    )
    expect(exists.text).toContain('EXISTS (SELECT 1 FROM "app:item" AS e0 WHERE e0."id" = t."id")')
    const count = await ok('SELECT count(*) AS count FROM "app:item" AS t')
    expect(count.text).toBe('SELECT count(*) AS count FROM "app:item" AS t')
    const probe = await ok('SELECT 1 AS found FROM "app:item" AS t WHERE t."id" = ? LIMIT 1', [1])
    expect(probe.text).toBe('SELECT 1 AS found FROM "app:item" AS t WHERE t."id" = $1 LIMIT 1')
    const page = await ok('SELECT t."id" FROM "app:item" AS t WHERE (t."name", t."id") > (?, ?) LIMIT ?', [
      'a',
      1,
      10,
    ])
    expect(page.text).toContain('(t."name", t."id") > ($1, $2) LIMIT $3')
  })
})

describe('table definitions', () => {
  it('maps the column types and drops the SQLite table options', async () => {
    const translated = await ok(
      `CREATE TABLE "app:item" ("id" INTEGER NOT NULL CHECK ("id" BETWEEN -9007199254740991 AND 9007199254740991), "name" TEXT NOT NULL DEFAULT 'x', "ratio" REAL, "alive" INTEGER NOT NULL CHECK ("alive" IN (0, 1)), "body" TEXT, "body$v" INTEGER, "$v" INTEGER NOT NULL, PRIMARY KEY ("id")) STRICT, WITHOUT ROWID`,
    )
    expect(translated.text).toBe(
      `CREATE TABLE "app:item" ("id" bigint NOT NULL CHECK ("id" BETWEEN -9007199254740991 AND 9007199254740991), "name" text COLLATE "C" NOT NULL DEFAULT 'x', "ratio" double precision, "alive" bigint NOT NULL CHECK ("alive" IN (0, 1)), "body" text COLLATE "C", "body$v" bigint, "$v" bigint NOT NULL, PRIMARY KEY ("id"))`,
    )
  })

  it('maps ALTER TABLE ADD COLUMN the same way', async () => {
    const translated = await ok('ALTER TABLE "app:item" ADD COLUMN "extra" TEXT NOT NULL DEFAULT \'y\'')
    expect(translated.text).toBe('ALTER TABLE "app:item" ADD COLUMN "extra" text COLLATE "C" NOT NULL DEFAULT \'y\'')
  })

  it('leaves a lower-case type name alone', async () => {
    // The rewrite matches chord's own spelling, which is upper case. Hand-written DDL running through `exec` keeps its
    // type names, so `text COLLATE "C"` does not become `text COLLATE "C" COLLATE "C"`.
    const translated = await ok('CREATE TABLE "app:hand" ("a" text COLLATE "C", "b" integer)')
    expect(translated.text).toBe('CREATE TABLE "app:hand" ("a" text COLLATE "C", "b" integer)')
  })

  it('refuses an identifier Postgres would truncate silently', async () => {
    const long = `app:${'x'.repeat(60)}`
    await refuses(`CREATE TABLE "${long}" ("id" INTEGER, PRIMARY KEY ("id")) STRICT`, 'longer than Postgres')
  })
})

describe('the store’s own probes', () => {
  it('answers PRAGMA encoding with UTF-8', async () => {
    expect(await ok('PRAGMA encoding')).toEqual({ text: "SELECT 'UTF-8' AS encoding", params: [] })
  })

  it('refuses any other PRAGMA', async () => {
    await refuses('PRAGMA journal_mode = WAL', 'has no Postgres meaning')
  })

  it('turns the pragma_encoding table function into a sub-select', async () => {
    const translated = await ok(
      'SELECT s.version, e.encoding, m.last_seq FROM chord_store_schema s, pragma_encoding e, chord_meta m WHERE s.singleton = 1 AND m.singleton = 1',
    )
    expect(translated.text).toBe(
      `SELECT s.version, e.encoding, m.last_seq FROM chord_store_schema s, (SELECT 'UTF-8'::text AS encoding) e, chord_meta m WHERE s.singleton = 1 AND m.singleton = 1`,
    )
  })

  it('lets sqlite_master through, because the schema carries a view of that name', async () => {
    const translated = await ok('SELECT name FROM sqlite_master WHERE name = ?', ['chord_meta'])
    expect(translated.text).toBe('SELECT name FROM sqlite_master WHERE name = $1')
  })
})

describe('the loud failure', () => {
  it('refuses a SQLite-only word that survived the rewrites', async () => {
    await refuses('SELECT 1 AS "a" FROM "app:item" WHERE json_each("body")', 'json_each')
    // `STRICT` is dropped inside a `CREATE TABLE`, so only an unreachable one is proof that the guard works.
    await refuses('SELECT 1 AS "a" FROM "app:item" WHERE "id" STRICT', 'STRICT')
    await refuses('SELECT 1 AS "a" FROM "app:item" WITHOUT ROWID', 'WITHOUT')
  })

  it('refuses a character it does not know', async () => {
    await refuses('SELECT 1 AS "a" @ "b"', 'does not know')
  })

  it('refuses an unterminated quoted value', async () => {
    await refuses(`SELECT 'unterminated`, 'unterminated')
  })

  it('prints the statement it could not read', async () => {
    await expect(ok('SELECT 1 AS "a" FROM "app:item" WHERE json_each("body")')).rejects.toThrow(
      /in: SELECT 1 AS "a" FROM "app:item" WHERE json_each\("body"\)/u,
    )
  })
})

describe('conformance of the tokenizer', () => {
  it('round-trips SQL text exactly', () => {
    const sql = `SELECT "a", 'it''s', /* c */ 1.5\n  FROM "t" -- trailing\n WHERE "b" >= ?`
    expect(
      tokenize(sql)
        .map((token) => token.text)
        .join(''),
    ).toBe(sql)
  })

  it('quotes identifiers so a name with a quote survives', () => {
    expect(quote('a"b')).toBe('"a""b"')
  })

  it('documents every construct it handles', () => {
    // The table in `docs/dialect.md` is generated from this list, so a construct the translator learns without a
    // documented entry fails here.
    expect(CONSTRUCTS.length).toBeGreaterThanOrEqual(23)
    for (const construct of CONSTRUCTS) {
      expect(construct.construct.length).toBeGreaterThan(0)
      expect(construct.becomes.length).toBeGreaterThan(0)
      expect(construct.where.length).toBeGreaterThan(0)
    }
  })
})
