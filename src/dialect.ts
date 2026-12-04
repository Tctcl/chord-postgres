/**
 * The SQL dialect layer: translates the SQLite SQL that chord's store emits into PostgreSQL.
 *
 * This is the whole of the impedance mismatch between the two databases, in one module, with one entry point
 * ({@link translate}) and one table of handled constructs ({@link CONSTRUCTS}). It is a *translator*, not a parser: it
 * tokenizes the statement (so quoted identifiers and string literals are never rewritten), rewrites the small, closed
 * set of constructs chord emits, and **throws** on anything it does not recognise. Guessing silently is the failure
 * mode this package cannot afford: mis-translated SQL on Postgres writes the wrong row instead of failing a test.
 *
 * Two rules keep the translation honest:
 *
 * 1. Every rewrite matches a *statement shape* chord is known to emit (the table in `docs/dialect.md`), on tokens —
 *    not with a regular expression over the text.
 * 2. Nothing SQLite-specific may reach Postgres unnoticed: `?`, `STRICT`, `WITHOUT ROWID`, `json_each`, `sqlite_master`
 *    and any `PRAGMA` but `encoding` are refused if they survive the rewrites, so a construct added by a future chord
 *    release fails here rather than becoming a wrong answer later.
 */
import type { SqliteValue } from '@earendil-works/chord/sqlite'

/** The column kinds the catalogue reports: one per SQL type this adapter declares. */
export type ColumnKind = 'text' | 'bigint' | 'smallint' | 'double' | 'bytea' | 'other'

/** What the translator needs to know about a table, read once by the catalogue and cached there. */
export interface TableInfo {
  /** The primary key's columns, in key order: the conflict target of chord's `INSERT OR REPLACE`. */
  readonly key: readonly string[]
  /** Each column's kind, by name. */
  readonly columns: ReadonlyMap<string, ColumnKind>
}

/** Resolves a table (`"<owner>:<table>"`, or one of the store's own `chord_*` tables). */
export type TableLookup = (table: string) => Promise<TableInfo | undefined>

/** A statement this adapter cannot run on Postgres. Never thrown for a database error: only for SQL it cannot read. */
export class UnsupportedSqlError extends Error {
  readonly sql: string

  constructor(sql: string, reason: string) {
    super(`chord-postgres: ${reason}\n  in: ${sql.trim()}`)
    this.name = 'UnsupportedSqlError'
    this.sql = sql
  }
}

/** A translated statement: its text, and the bindings in the order its placeholders expect them. A binding an array is
 * one chord passed as JSON and `inArray` turned into the array Postgres compares. */
export interface Translated {
  readonly text: string
  readonly params: readonly unknown[]
}

/**
 * Every SQLite construct the store's SQL generator uses, what it becomes here, and where in chord it comes from.
 *
 * The `where` column cites chord 1.8.0's `dist/`; `docs/port-chord-<version>.md` re-checks this table against every
 * chord release, which is the package's stated maintenance contract.
 */
export const CONSTRUCTS: readonly {
  readonly construct: string
  readonly becomes: string
  readonly where: string
}[] = [
  {
    construct: '`?` positional placeholders',
    becomes: '`$1`, `$2`, … — numbered left to right, counted outside literals and quoted identifiers',
    where: 'every statement the store emits',
  },
  {
    construct: '`INSERT OR REPLACE INTO t (c…) VALUES (…)`',
    becomes: '`INSERT … ON CONFLICT (key) DO UPDATE SET c = EXCLUDED.c`; the key comes from the catalogue',
    where: '`store/sql.js` (`putSql`), `store/catalog.js`',
  },
  {
    construct: '`INSERT OR IGNORE INTO t …`',
    becomes: '`INSERT … ON CONFLICT DO NOTHING`',
    where: '`sqlite/migrations.js` (`applySqliteMigrations`)',
  },
  {
    construct: '`x IN (SELECT value FROM json_each(?))`',
    becomes: '`x = ANY(?::<column type>[])`, bound as a JavaScript array',
    where: '`store/sql.js` (`whereSql`, `inArray`)',
  },
  {
    construct: '`l<N>(value) AS MATERIALIZED (SELECT value FROM json_each(?))`',
    becomes: 'the same CTE over `jsonb_array_elements_text(?::jsonb)`',
    where: '`store/read-plan.js` (`PlanShape.armsText`, a page within a listed key)',
  },
  {
    construct: '`x IN (SELECT value FROM l<N> [WHERE value …])`',
    becomes: 'the same sub-select, each `value` cast to `x`’s kind (`::bigint`, `COLLATE "C"` for text)',
    where: '`store/read-plan.js` (`PlanShape.armsText`, the arms’ list reads)',
  },
  {
    construct: '`SELECT j.key AS "~at", … FROM json_each(?) AS j JOIN t ON t.k = json_extract(j.value, \'$[n]\')`',
    becomes: '`jsonb_array_elements(?::jsonb) WITH ORDINALITY AS j(value, ordinality)`, `(j.ordinality - 1)`, `(j.value->>n)::<t.k’s type>`',
    where: '`store/sql.js` (`getManyColumns`), `store/cache-step.js` (the cached read-back)',
  },
  {
    construct: '`x GLOB \'pre*\'`',
    becomes: '`x LIKE \'pre%\'` — refused for a pattern with `?`, `[…]`, `%`, `_` or a backslash',
    where: '`@earendil-works/pi-durable`’s `storage/store/migrations.js` (the document-address candidates)',
  },
  {
    construct: 'a unary `+` on a value (`LIMIT +?`, `+"c" = ?`)',
    becomes: 'the value itself — SQLite’s no-op plus, which Postgres has for numbers only',
    where: '`BOUND_LIMIT` (`store/engine.js`, `store/outbox.js`, `store/export.js`, `store/read-plan.js`, `store/sql.js`) and `store/cache-index.js` (`heldConditions`)',
  },
  {
    construct: 'scalar `max(a, b)` / `min(a, b)`',
    becomes: '`CASE WHEN a IS NULL OR b IS NULL THEN NULL ELSE GREATEST(a, b) END` (SQLite’s NULL rule)',
    where: '`store/sql.js` (`exprSql`)',
  },
  {
    construct: '`CROSS JOIN t AS p ON …`',
    becomes: '`INNER JOIN t AS p ON …` — Postgres allows no join condition on `CROSS JOIN`',
    where: '`store/read-plan.js` (`fromClause`, a joined column set)',
  },
  {
    construct: '`TEXT` columns',
    becomes: '`text COLLATE "C"` — chord compares text by code point, which is UTF-8 byte order',
    where: '`store/sql.js` (`columnSql`), `store/schema.js`',
  },
  {
    construct: '`INTEGER` columns and keys',
    becomes: '`bigint` (chord’s `int` is a safe integer; the ±2^53−1 `CHECK` is kept)',
    where: '`store/sql.js` (`columnSql`), `store/schema.js`',
  },
  {
    construct: '`REAL` columns',
    becomes: '`double precision` — Postgres `REAL` is `float4` and would lose digits',
    where: '`store/sql.js` (`columnSql`, `num` columns)',
  },
  {
    construct: '`json(...)` columns',
    becomes: '`text`, unchanged: chord stores the serialized JSON itself and parses it on read',
    where: '`store/sql.js` (`columnSql`), `store/rows.js`',
  },
  {
    construct: '`bool` columns',
    becomes: '`bigint` with `CHECK (c IN (0, 1))` — chord reads `value === 1`, never a Postgres `boolean`',
    where: '`store/sql.js` (`columnSql`), `store/rows.js` (`decodeScalar`)',
  },
  {
    construct: '`STRICT`, `WITHOUT ROWID`',
    becomes: 'dropped — Postgres has no such table options',
    where: '`store/sql.js` (`createTableSql`), `store/schema.js`, `sqlite/migrations.js`',
  },
  {
    construct: '`PRAGMA encoding`',
    becomes: '`SELECT \'UTF-8\' AS encoding` — Postgres stores valid UTF-8 or rejects the value',
    where: '`store/schema.js` (`applyStoreSchema`)',
  },
  {
    construct: '`pragma_encoding` (a table-valued function in a `FROM`)',
    becomes: '`(SELECT \'UTF-8\'::text AS encoding)`',
    where: '`store/schema.js` (`CURRENT_META`)',
  },
  {
    construct: '`sqlite_master`',
    becomes: 'a compatibility view over `pg_catalog`, created in the adapter’s schema',
    where: '`store/import.js` (the “the backend holds a store already” check)',
  },
  {
    construct: '`count(*) AS count`, `max(id)`, every other `int8`',
    becomes: 'a JavaScript number — a `pg` type parser converts `int8`; outside the safe range it throws',
    where: '`store/read-plan.js` (`count`), pi-durable’s `SELECT max("id")`',
  },
  {
    construct: '`BEGIN IMMEDIATE`, the writer lock',
    becomes: '`BEGIN` + `pg_advisory_xact_lock` on the schema, taken in one round trip',
    where: 'chord’s own SQLite adapters (`sqlite/node.js`); the store assumes one writer per session',
  },
  {
    construct: 'DDL inside a transaction',
    becomes: 'unchanged — Postgres DDL is transactional, so `evolveTable` commits or rolls back with its commit',
    where: '`store/table-writes.js`',
  },
]

type TokenKind = 'space' | 'line-comment' | 'block-comment' | 'string' | 'identifier' | 'word' | 'number' | 'punct'

interface Token {
  kind: TokenKind
  text: string
}

const PUNCTUATION = new Set(['(', ')', ',', ';', '.', '*', '+', '-', '/', '%', '=', '<', '>', '!', '|', ':', '[', ']'])
const WORD_START = /[A-Za-z_\u0080-\uffff]/u
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/u
const DIGIT = /[0-9]/
const WHITESPACE = /\s/u

/** Words that end a table reference: they are never an alias. */
const NOT_AN_ALIAS = new Set([
  'AS',
  'ON',
  'WHERE',
  'JOIN',
  'CROSS',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'ORDER',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'SET',
  'VALUES',
  'USING',
  'UNION',
  'RETURNING',
  'AND',
  'OR',
])

/**
 * Splits SQL into tokens, keeping whitespace and comments so that the text can be re-emitted unchanged apart from the
 * rewrites. A quoted identifier and a string literal are one opaque token: no rewrite ever looks inside one.
 */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  while (at < sql.length) {
    const rest = sql.slice(at)
    const char = sql[at] as string

    if (WHITESPACE.test(char)) {
      const length = /^\s+/u.exec(rest)?.[0].length ?? 1
      tokens.push({ kind: 'space', text: sql.slice(at, at + length) })
      at += length
      continue
    }
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', at)
      const stop = end === -1 ? sql.length : end
      tokens.push({ kind: 'line-comment', text: sql.slice(at, stop) })
      at = stop
      continue
    }
    if (rest.startsWith('/*')) {
      const end = sql.indexOf('*/', at + 2)
      const stop = end === -1 ? sql.length : end + 2
      tokens.push({ kind: 'block-comment', text: sql.slice(at, stop) })
      at = stop
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      let cursor = at + 1
      for (;;) {
        const next = sql.indexOf(char, cursor)
        if (next === -1) throw new UnsupportedSqlError(sql, `an unterminated ${char} quoting at offset ${String(at)}`)
        // A doubled quote is an escaped quote, not the end of the value.
        if (sql[next + 1] === char) {
          cursor = next + 2
          continue
        }
        cursor = next + 1
        break
      }
      tokens.push({ kind: char === "'" ? 'string' : 'identifier', text: sql.slice(at, cursor) })
      at = cursor
      continue
    }
    if (char === '?') {
      tokens.push({ kind: 'punct', text: char })
      at += 1
      continue
    }
    if (DIGIT.test(char)) {
      const length = /^[0-9][0-9.]*/u.exec(rest)?.[0].length ?? 1
      tokens.push({ kind: 'number', text: sql.slice(at, at + length) })
      at += length
      continue
    }
    if (WORD_START.test(char)) {
      let cursor = at + 1
      while (cursor < sql.length && WORD_PART.test(sql[cursor] as string)) cursor += 1
      tokens.push({ kind: 'word', text: sql.slice(at, cursor) })
      at = cursor
      continue
    }
    if (PUNCTUATION.has(char)) {
      tokens.push({ kind: 'punct', text: char })
      at += 1
      continue
    }
    throw new UnsupportedSqlError(sql, `the character ${JSON.stringify(char)}, which this translator does not know`)
  }
  return tokens
}

const significant = (token: Token): boolean =>
  token.kind !== 'space' && token.kind !== 'line-comment' && token.kind !== 'block-comment'

/** A significant token with its position in the token list. */
interface Mark {
  readonly at: number
  readonly token: Token
}

function marks(tokens: readonly Token[]): Mark[] {
  const found: Mark[] = []
  tokens.forEach((token, at) => {
    if (significant(token)) found.push({ at, token })
  })
  return found
}

function isWord(token: Token | undefined, ...words: string[]): boolean {
  if (token === undefined || token.kind !== 'word') return false
  const upper = token.text.toUpperCase()
  return words.includes(upper)
}

function isPunct(token: Token | undefined, text: string): boolean {
  return token !== undefined && token.kind === 'punct' && token.text === text
}

/** The name a quoted identifier holds; `undefined` for a word, a literal or nothing. */
function identifierName(token: Token | undefined): string | undefined {
  if (token === undefined || token.kind !== 'identifier') return undefined
  return token.text.slice(1, -1).replaceAll('""', '"')
}

/** The name a table reference holds: chord writes its own tables bare and app tables quoted. */
function anyName(token: Token | undefined): string | undefined {
  const quoted = identifierName(token)
  if (quoted !== undefined) return quoted
  return token !== undefined && token.kind === 'word' ? token.text : undefined
}

/** Postgres truncates an identifier longer than this silently, which would merge two tables. */
const MAX_IDENTIFIER_BYTES = 63

/**
 * Translates one statement of chord's store.
 *
 * @param sql the SQLite SQL, as chord generated it
 * @param params the bindings, in `?` order
 * @param lookup resolves a table's key and column kinds; consulted only by a construct that needs them
 */
export async function translate(sql: string, params: readonly SqliteValue[], lookup: TableLookup): Promise<Translated> {
  const pragma = /^\s*PRAGMA\s+([A-Za-z_]+)([^;]*);?\s*$/iu.exec(sql)
  if (pragma !== null) {
    const [, name, rest] = pragma
    if ((name as string).toLowerCase() !== 'encoding' || (rest as string).trim() !== '') {
      throw new UnsupportedSqlError(sql, `the PRAGMA ${String(name)}${String(rest).trim()} has no Postgres meaning`)
    }
    if (params.length > 0) throw new UnsupportedSqlError(sql, 'a PRAGMA takes no bindings')
    // Postgres stores valid UTF-8 or rejects the value, so the encoding is UTF-8 by construction.
    return { text: "SELECT 'UTF-8' AS encoding", params: [] }
  }

  const translation = new Translation(sql, tokenize(sql), [...params], lookup)
  translation.numberPlaceholders()
  await translation.rewriteInArray()
  translation.rewriteListCtes()
  await translation.rewriteListReads()
  await translation.rewriteJsonKeys()
  translation.rewriteJsonEachTable()
  translation.rewriteGlob()
  translation.rewriteUnaryPlus()
  await translation.rewriteInsert()
  translation.rewriteScalarGreatest()
  translation.rewriteCrossJoin()
  translation.rewritePragmaTable()
  translation.rewriteTypes()
  translation.assertNoResidue()
  return { text: translation.text(), params: translation.bound }
}

/** The mutable state of one translation: its tokens, its bindings and the table lookup. */
class Translation {
  readonly sql: string
  readonly #tokens: Token[]
  readonly #lookup: TableLookup
  readonly bound: unknown[]

  constructor(sql: string, tokens: Token[], params: SqliteValue[], lookup: TableLookup) {
    this.sql = sql
    this.#tokens = tokens
    this.bound = params
    this.#lookup = lookup
  }

  text(): string {
    return this.#tokens.map((token) => token.text).join('')
  }

  #require(condition: boolean, reason: string): void {
    if (!condition) throw new UnsupportedSqlError(this.sql, reason)
  }

  /** Replaces the tokens in `[from, to)` with one token. */
  #replace(from: number, to: number, text: string): void {
    this.#tokens.splice(from, Math.max(0, to - from), { kind: 'punct', text })
  }

  /**
   * `?` → `$n`. The count must match the bindings: a mismatch means the store and this adapter disagree about the
   * statement, and running it anyway would bind the wrong value to the wrong column.
   */
  numberPlaceholders(): void {
    let index = 0
    for (const token of this.#tokens) {
      if (token.kind !== 'punct' || token.text !== '?') continue
      index += 1
      this.#require(
        index <= this.bound.length,
        `the statement has more placeholders (${String(index)}) than bindings (${String(this.bound.length)})`,
      )
      token.text = `$${String(index)}`
    }
    this.#require(
      index === this.bound.length,
      `the statement has ${String(index)} placeholders but ${String(this.bound.length)} bindings`,
    )
  }

  /** The parameter index of a `$n` token. */
  #paramIndex(token: Token): number {
    const match = /^\$(\d+)$/u.exec(token.text)
    this.#require(match !== null, 'a placeholder that is not numbered')
    return Number((match as RegExpExecArray)[1])
  }

  /** The tables a statement names, with their aliases: what a column reference resolves against. */
  #tables(): { name: string; alias: string }[] {
    const all = marks(this.#tokens)
    const found: { name: string; alias: string }[] = []
    for (let index = 0; index < all.length; index += 1) {
      if (!isWord(all[index]?.token, 'FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE')) continue
      // `FROM (SELECT …)` is a sub-query this translator does not model; chord never puts a column reference of one
      // into an `inArray`, so skipping is safe and a mismatch fails loudly in `#tableOf`.
      const name = anyName(all[index + 1]?.token)
      if (name === undefined) continue
      const next = all[index + 2]?.token
      const alias = isWord(next, 'AS')
        ? anyName(all[index + 3]?.token)
        : anyName(next) !== undefined && !isWord(next, ...NOT_AN_ALIAS)
          ? anyName(next)
          : undefined
      found.push({ name, alias: alias ?? name })
    }
    return found
  }

  /** The table a column reference belongs to: by alias, or the statement's first table when it has none. */
  #tableOf(alias: string | undefined): string {
    const tables = this.#tables()
    if (alias === undefined) {
      const first = tables[0]
      this.#require(first !== undefined, 'a column reference of a statement that names no table')
      return (first as { name: string }).name
    }
    const match = tables.find((table) => table.alias === alias)
    this.#require(match !== undefined, `a column reference through the alias "${alias}", which names no table`)
    return (match as { name: string }).name
  }

  /**
   * `x IN (SELECT value FROM json_each($n))` → `x = ANY($n::<type>[])`, with the binding turned from the JSON text
   * chord binds into the array Postgres compares. The column's declared type decides the array's type: comparing a
   * `bigint` column to `text[]` is an error Postgres raises, and comparing both sides as text would compare formatted
   * numbers.
   */
  async rewriteInArray(): Promise<void> {
    let from = 0
    for (;;) {
      const all = marks(this.#tokens)
      const at = all.findIndex(
        (mark, index) => index >= from && isWord(mark.token, 'IN') && isPunct(all[index + 1]?.token, '('),
      )
      if (at === -1) return

      if (!isWord(all[at + 2]?.token, 'SELECT')) {
        // A literal list (`CHECK (c IN (0, 1))`, which chord emits for `bool` columns) is valid Postgres already.
        this.#require(
          this.#isTableDdl(),
          'an `IN (…)` list that is not a literal list in a table definition',
        )
        from = at + 2
        continue
      }

      const shape = all.slice(at + 2, at + 10).map((mark) => mark.token)
      const isIdiom =
        isWord(shape[0], 'SELECT') &&
        isWord(shape[1], 'VALUE') &&
        isWord(shape[2], 'FROM') &&
        isWord(shape[3], 'JSON_EACH') &&
        isPunct(shape[4], '(') &&
        shape[5]?.kind === 'punct' &&
        /^\$\d+$/u.test(shape[5].text) &&
        isPunct(shape[6], ')') &&
        isPunct(shape[7], ')')
      // Any other sub-select is SQL Postgres also runs (`pi-durable` 1.8's store migration selects its candidates this
      // way); it is left as it stands, and the rules below and `assertNoResidue` still apply inside it.
      if (!isIdiom) {
        from = at + 2
        continue
      }

      const columnToken = all[at - 1]?.token
      const column = identifierName(columnToken)
      this.#require(column !== undefined, 'an `IN (json_each(…))` whose column is not a quoted identifier')
      const alias = isPunct(all[at - 2]?.token, '.') ? anyName(all[at - 3]?.token) : undefined
      const table = await this.#lookup(this.#tableOf(alias))
      this.#require(table !== undefined, `an \`inArray\` on "${String(column)}", a column of no describable table`)
      const kind = (table as TableInfo).columns.get(column as string)
      this.#require(kind !== undefined, `an \`inArray\` on "${String(column)}", which is no column of that table`)
      const arrayType = ARRAY_TYPES[kind as ColumnKind]
      this.#require(arrayType !== undefined, `an \`inArray\` on a column of the kind "${String(kind)}"`)

      const paramToken = shape[5] as Token
      const index = this.#paramIndex(paramToken)
      this.bound[index - 1] = arrayBinding(String(this.bound[index - 1] ?? ''), kind as ColumnKind, this.sql)

      const closeParen = all[at + 9] as Mark
      this.#replace(
        all[at]?.at as number,
        closeParen.at + 1,
        `= ANY(${paramToken.text}::${String(arrayType)}[])`,
      )
    }
  }

  /**
   * `INSERT OR REPLACE` / `INSERT OR IGNORE` → `ON CONFLICT`. `OR REPLACE` is SQLite's delete-then-insert; a declared
   * table's only unique constraint is its primary key (`store/sql.js` emits non-unique indexes), so an upsert over the
   * key is the same statement.
   */
  async rewriteInsert(): Promise<void> {
    const all = marks(this.#tokens)
    const insertAt = all.findIndex((mark) => isWord(mark.token, 'INSERT'))
    if (insertAt === -1) return
    const orMark = all[insertAt + 1]
    if (!isWord(orMark?.token, 'OR')) return

    const mode = all[insertAt + 2]?.token
    const intoMark = all[insertAt + 3]
    this.#require(isWord(mode, 'REPLACE', 'IGNORE'), `an \`INSERT OR ${String(mode?.text)}\``)
    this.#require(isWord(intoMark?.token, 'INTO'), 'an `INSERT OR …` that does not name `INTO` next')
    const tableName = anyName(all[insertAt + 4]?.token)
    this.#require(tableName !== undefined, 'an `INSERT OR …` without a table name')

    const open = all[insertAt + 5]
    this.#require(isPunct(open?.token, '('), 'an `INSERT OR …` without a column list')
    const columns: string[] = []
    let cursor = insertAt + 6
    for (;;) {
      const name = anyName(all[cursor]?.token)
      this.#require(name !== undefined, 'a column list this translator cannot read')
      columns.push(name as string)
      const next = all[cursor + 1]?.token
      if (isPunct(next, ')')) break
      this.#require(isPunct(next, ','), 'a column list without a comma')
      cursor += 2
    }

    // Drop `OR <mode>`, leaving exactly one space between `INSERT` and `INTO`.
    const start = orMark?.at as number
    this.#tokens.splice(start, (intoMark?.at as number) - start)
    if (this.#tokens[start - 1]?.kind === 'space' && this.#tokens[start]?.kind === 'space') {
      this.#tokens.splice(start, 1)
    }

    if (isWord(mode, 'IGNORE')) {
      this.#append(' ON CONFLICT DO NOTHING')
      return
    }

    const table = await this.#lookup(tableName as string)
    this.#require(
      table !== undefined,
      `an upsert into "${String(tableName)}", a table this adapter cannot describe`,
    )
    const key = (table as TableInfo).key
    this.#require(key.length > 0, `an upsert into "${String(tableName)}", which has no primary key`)
    for (const column of key) {
      this.#require(
        columns.includes(column),
        `an upsert into "${String(tableName)}" that omits its key column "${column}"`,
      )
    }
    const updates = columns.map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`).join(', ')
    this.#append(` ON CONFLICT (${key.map(quote).join(', ')}) DO UPDATE SET ${updates}`)
  }

  /** Appends text to the statement, in front of a trailing semicolon. */
  #append(text: string): void {
    let end = this.#tokens.length
    while (end > 0 && this.#tokens[end - 1]?.kind === 'space') end -= 1
    if (isPunct(this.#tokens[end - 1], ';')) end -= 1
    this.#tokens.splice(end, 0, { kind: 'word', text })
  }

  /**
   * The paged read's list CTE (`store/read-plan.js`, the arms of a page within a listed key): SQLite parses the list
   * once, in `l<N>(value) AS MATERIALIZED (SELECT value FROM json_each(?))`, and every arm reads it. Postgres reads the
   * same JSON array as text (`jsonb_array_elements_text`), and the list reads cast the text back to their column's kind
   * (`rewriteListReads`), so `IN` and the narrowing compare as the column does.
   */
  rewriteListCtes(): void {
    for (;;) {
      const all = marks(this.#tokens)
      const at = all.findIndex(
        (mark, index) =>
          isWord(mark.token, 'JSON_EACH') &&
          isWord(all[index - 1]?.token, 'FROM') &&
          isWord(all[index - 2]?.token, 'VALUE') &&
          isWord(all[index - 3]?.token, 'SELECT') &&
          isPunct(all[index - 4]?.token, '(') &&
          isWord(all[index - 5]?.token, 'MATERIALIZED') &&
          isWord(all[index - 6]?.token, 'AS'),
      )
      if (at === -1) return

      const param = all[at + 2]?.token
      this.#require(
        isPunct(all[at + 1]?.token, '(') &&
          param !== undefined &&
          /^\$\d+$/u.test(param.text) &&
          isPunct(all[at + 3]?.token, ')'),
        'a list CTE whose body is not `SELECT value FROM json_each(?)`',
      )
      this.#replace(
        (all[at] as Mark).at,
        (all[at + 3] as Mark).at + 1,
        `jsonb_array_elements_text(${(param as Token).text}::jsonb)`,
      )
    }
  }

  /**
   * The two list reads of that CTE: `x IN (SELECT value FROM l<N> WHERE value …)` casts every `value` to `x`'s kind, so
   * `IN` and the narrowing compare numbers as numbers and text as chord's code-point order (`COLLATE "C"`).
   */
  async rewriteListReads(): Promise<void> {
    for (;;) {
      const all = marks(this.#tokens)
      const at = all.findIndex(
        (mark, index) =>
          isWord(mark.token, 'IN') &&
          isPunct(all[index + 1]?.token, '(') &&
          isWord(all[index + 2]?.token, 'SELECT') &&
          isWord(all[index + 3]?.token, 'VALUE') &&
          isWord(all[index + 4]?.token, 'FROM') &&
          /^l\d+$/u.test(all[index + 5]?.token.text ?? ''),
      )
      if (at === -1) return

      const kind = await this.#columnKind(all, at - 1, 'a list read')
      const cast = LIST_CASTS[kind]
      this.#require(cast !== undefined, `a list read on a column of the kind "${kind}"`)
      let depth = 0
      let close: Mark | undefined
      for (let index = at + 1; index < all.length; index += 1) {
        const mark = all[index] as Mark
        if (isPunct(mark.token, '(')) depth += 1
        if (isPunct(mark.token, ')')) {
          depth -= 1
          if (depth === 0) {
            close = mark
            break
          }
        }
      }
      this.#require(close !== undefined, 'an `IN (…)` without its closing parenthesis')
      for (let index = at + 2; index < all.length && (all[index] as Mark).at < (close as Mark).at; index += 1) {
        const mark = all[index] as Mark
        if (isWord(mark.token, 'VALUE')) mark.token.text = cast as string
      }
    }
  }

  /**
   * `json_extract(j.value, '$[n]')` (chord 1.8's cached read-back, `store/sql.js` `getManyColumns`) →
   * `(j.value->>n)`, cast to the kind of the key column it is compared with. The element is read out of the JSON array
   * `j.value`; the left side says which type the comparison needs.
   */
  async rewriteJsonKeys(): Promise<void> {
    for (;;) {
      const all = marks(this.#tokens)
      const at = all.findIndex((mark) => isWord(mark.token, 'JSON_EXTRACT'))
      if (at === -1) return

      const alias = anyName(all[at + 2]?.token)
      const path = all[at + 6]?.token
      this.#require(
        isPunct(all[at + 1]?.token, '(') &&
          alias !== undefined &&
          isPunct(all[at + 3]?.token, '.') &&
          isWord(all[at + 4]?.token, 'VALUE') &&
          isPunct(all[at + 5]?.token, ',') &&
          path !== undefined &&
          path.kind === 'string' &&
          isPunct(all[at + 7]?.token, ')'),
        'a `json_extract` that is not `json_extract(j.value, \'$[n]\')`',
      )
      const element = /^\$\[(\d+)\]$/u.exec((path as Token).text.slice(1, -1))
      this.#require(element !== null, 'a `json_extract` path that is not one array element')
      this.#require(isPunct(all[at - 1]?.token, '='), 'a `json_extract` that does not compare to one column')
      const kind = await this.#columnKind(all, at - 2, 'a JSON key element')
      const cast = JSON_ELEMENT_CASTS[kind]
      this.#require(cast !== undefined, `a JSON key element compared with a column of the kind "${kind}"`)
      this.#replace(
        (all[at] as Mark).at,
        (all[at + 7] as Mark).at + 1,
        `(${alias as string}.value->>${String((element as RegExpExecArray)[1])})${cast as string}`,
      )
    }
  }

  /**
   * `FROM json_each(?) AS j` (the same cached read-back) → `jsonb_array_elements($n::jsonb) WITH ORDINALITY AS
   * j(value, ordinality)`: a set of JSON elements with their 1-based positions. `j.key` is then the 0-based position
   * chord reads back into its array (`store/cache-step.js`), so it becomes `(j.ordinality - 1)`.
   */
  rewriteJsonEachTable(): void {
    for (;;) {
      const all = marks(this.#tokens)
      const at = all.findIndex((mark, index) => isWord(mark.token, 'JSON_EACH') && isWord(all[index - 1]?.token, 'FROM'))
      if (at === -1) return

      const param = all[at + 2]?.token
      const alias = all[at + 5]
      const name = anyName(alias?.token)
      this.#require(
        isPunct(all[at + 1]?.token, '(') &&
          param !== undefined &&
          /^\$\d+$/u.test(param.text) &&
          isPunct(all[at + 3]?.token, ')') &&
          isWord(all[at + 4]?.token, 'AS') &&
          name !== undefined,
        'a `FROM json_each(?)` that is not the cached read-back’s shape',
      )
      const aliasMark = alias as Mark
      this.#replace(
        (all[at] as Mark).at,
        aliasMark.at + 1,
        `jsonb_array_elements(${(param as Token).text}::jsonb) WITH ORDINALITY AS ${name as string}(value, ordinality)`,
      )

      for (;;) {
        const fresh = marks(this.#tokens)
        const keyAt = fresh.findIndex(
          (mark, index) =>
            isWord(mark.token, 'KEY') &&
            isPunct(fresh[index - 1]?.token, '.') &&
            anyName(fresh[index - 2]?.token) === name,
        )
        if (keyAt === -1) break
        this.#replace(
          (fresh[keyAt - 2] as Mark).at,
          (fresh[keyAt] as Mark).at + 1,
          `(${name as string}.ordinality - 1)`,
        )
      }
    }
  }

  /**
   * `x GLOB 'pre*'` → `x LIKE 'pre%'`: `pi-durable` 1.8's store migration finds Durable's documents by their scope
   * prefix. Postgres has no `GLOB`; its `LIKE` is case-sensitive as `GLOB` is, and agrees on every pattern without
   * GLOB's other metacharacters (`?`, `[…]`), which this rule refuses rather than translating.
   */
  rewriteGlob(): void {
    const all = marks(this.#tokens)
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const mark = all[index] as Mark
      if (!isWord(mark.token, 'GLOB')) continue
      const pattern = all[index + 1]?.token
      this.#require(pattern !== undefined && pattern.kind === 'string', 'a `GLOB` without a string pattern')
      const raw = (pattern as Token).text.slice(1, -1).replaceAll("''", "'")
      this.#require(
        !/[?[\]\\%_]/u.test(raw),
        'a `GLOB` pattern with a metacharacter this translator cannot express as a `LIKE` pattern',
      )
      const like = raw.replaceAll('*', '%')
      mark.token.text = 'LIKE'
      ;(pattern as Token).text = `'${like.replaceAll("'", "''")}'`
    }
  }

  /**
   * A unary `+` on a value — `LIMIT +?` (`BOUND_LIMIT`) and `+"c" = ?` (a `where` term kept off an index) — → the value
   * itself. SQLite's unary plus is a no-op; Postgres has it for numbers only, so `+"c"` on a `text` column is an error.
   * A binary `+` has a value on its left and stays.
   */
  rewriteUnaryPlus(): void {
    for (let index = this.#tokens.length - 1; index >= 0; index -= 1) {
      const token = this.#tokens[index]
      if (!isPunct(token, '+')) continue
      const before = this.#previousSignificant(index)
      const after = this.#nextSignificant(index)
      const value =
        after !== undefined &&
        (after.kind === 'identifier' || after.kind === 'number' || (after.kind === 'punct' && /^\$\d+$/u.test(after.text)))
      this.#require(value, 'a `+` that starts no value this translator knows')
      const startsTerm =
        before === undefined ||
        isPunct(before, '(') ||
        isPunct(before, ',') ||
        (before.kind === 'word' && UNARY_PLUS_BEFORE.has(before.text.toUpperCase()))
      if (!startsTerm) continue
      this.#tokens.splice(index, 1)
    }
  }

  /** The significant token before `at` in the token list. */
  #previousSignificant(at: number): Token | undefined {
    for (let index = at - 1; index >= 0; index -= 1) {
      const token = this.#tokens[index]
      if (token !== undefined && significant(token)) return token
    }
    return undefined
  }

  /** The significant token after `at` in the token list. */
  #nextSignificant(at: number): Token | undefined {
    for (let index = at + 1; index < this.#tokens.length; index += 1) {
      const token = this.#tokens[index]
      if (token !== undefined && significant(token)) return token
    }
    return undefined
  }

  /**
   * The kind of the column reference `at` names (a quoted identifier, optionally after `alias.`), resolved through the
   * statement's tables. A column the catalogue cannot describe is refused: the cast would be a guess.
   */
  async #columnKind(all: readonly Mark[], at: number, what: string): Promise<ColumnKind> {
    const column = identifierName(all[at]?.token)
    this.#require(column !== undefined, `${what} whose column is not a quoted identifier`)
    const alias = isPunct(all[at - 1]?.token, '.') ? anyName(all[at - 2]?.token) : undefined
    const table = await this.#lookup(this.#tableOf(alias))
    this.#require(table !== undefined, `${what} on "${String(column)}", a column of no describable table`)
    const kind = (table as TableInfo).columns.get(column as string)
    this.#require(kind !== undefined, `${what} on "${String(column)}", which is no column of that table`)
    return kind as ColumnKind
  }

  /**
   * Scalar `max(a, b)` / `min(a, b)` → `GREATEST`/`LEAST` guarded for SQLite's NULL rule: SQLite's scalar `max` is NULL
   * when any argument is, while Postgres' `GREATEST` ignores NULLs. The placeholders are already numbered, so
   * repeating an argument `$n` costs no extra binding.
   */
  rewriteScalarGreatest(): void {
    for (;;) {
      const all = marks(this.#tokens)
      // The first `max`/`min` with exactly two top-level arguments; a one-argument one is the aggregate, which
      // Postgres has too, so it is skipped rather than refused.
      let applied = false
      for (let at = 0; at < all.length && !applied; at += 1) {
        if (!isWord(all[at]?.token, 'MAX', 'MIN') || !isPunct(all[at + 1]?.token, '(')) continue
        const name = ((all[at] as Mark).token.text ?? '').toUpperCase()
        let depth = 0
        let comma: Mark | undefined
        let close: Mark | undefined
        for (let index = at + 1; index < all.length; index += 1) {
          const mark = all[index] as Mark
          if (isPunct(mark.token, '(') || isPunct(mark.token, '[')) depth += 1
          if (isPunct(mark.token, ')') || isPunct(mark.token, ']')) {
            depth -= 1
            if (depth === 0) {
              close = mark
              break
            }
          }
          if (isPunct(mark.token, ',') && depth === 1 && comma === undefined) comma = mark
        }
        this.#require(close !== undefined, 'a function call without its closing parenthesis')
        if (comma === undefined) continue

        const openAt = (all[at + 1] as Mark).at
        const first = this.#textBetween(openAt + 1, comma.at).trim()
        const second = this.#textBetween(comma.at + 1, (close as Mark).at).trim()
        const greatest = name === 'MAX' ? 'GREATEST' : 'LEAST'
        this.#replace(
          (all[at] as Mark).at,
          (close as Mark).at + 1,
          `CASE WHEN ${first} IS NULL OR ${second} IS NULL THEN NULL ELSE ${greatest}(${first}, ${second}) END`,
        )
        applied = true
      }
      if (!applied) return
    }
  }

  /** Whether the statement defines or alters a table, where a literal `IN (…)` is a `CHECK`, not a filter. */
  #isTableDdl(): boolean {
    const all = marks(this.#tokens)
    const head = all[0]?.token
    return (isWord(head, 'CREATE') || isWord(head, 'ALTER')) && isWord(all[1]?.token, 'TABLE')
  }

  /** The SQL text between two token offsets. */
  #textBetween(from: number, to: number): string {
    return this.#tokens
      .slice(from, to)
      .map((token) => token.text)
      .join('')
  }

  /** `CROSS JOIN t AS p ON …` → `INNER JOIN t AS p ON …`: Postgres allows no join condition on `CROSS JOIN`. */
  rewriteCrossJoin(): void {
    const all = marks(this.#tokens)
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (!isWord(all[index]?.token, 'CROSS')) continue
      this.#require(isWord(all[index + 1]?.token, 'JOIN'), 'a `CROSS` that is not a `CROSS JOIN`')
      // The joined table, then its alias in either spelling, then the condition: only a `CROSS JOIN` with an `ON` needs
      // the rewrite, because Postgres rejects a join condition on `CROSS JOIN` and a bare one means the same as here.
      let after = index + 3
      if (isWord(all[after]?.token, 'AS')) after += 2
      else if (anyName(all[after]?.token) !== undefined && !isWord(all[after]?.token, ...NOT_AN_ALIAS)) after += 1
      if (!isWord(all[after]?.token, 'ON')) continue
      ;(all[index] as Mark).token.text = 'INNER'
    }
  }

  /** `pragma_encoding` in a `FROM` list → `(SELECT 'UTF-8'::text AS encoding)`. */
  rewritePragmaTable(): void {
    for (const token of this.#tokens) {
      if (isWord(token, 'PRAGMA_ENCODING')) token.text = "(SELECT 'UTF-8'::text AS encoding)"
    }
  }

  /**
   * The DDL type map: `TEXT` → `text COLLATE "C"`, `INTEGER` → `bigint`, `REAL` → `double precision`, and the table
   * options Postgres does not have are dropped. Applied to `CREATE TABLE` and `ALTER TABLE` only: a `text` in a
   * `SELECT` list is a cast, and a `REAL` in a `SELECT` is a type name, but neither is a chord construct.
   */
  rewriteTypes(): void {
    if (this.#isTableDdl()) {
      for (const token of this.#tokens) {
        if (token.kind !== 'word') continue
        // Matched case-sensitively on purpose: chord's `columnSql` and `store/schema.js` spell the type names in upper
        // case, so an upper-case word is chord's and a lower-case one (hand-written DDL in the same `exec`, say) is
        // not. That keeps `text COLLATE "C"` from becoming `text COLLATE "C" COLLATE "C"`.
        if (token.text === 'TEXT') token.text = 'text COLLATE "C"'
        else if (token.text === 'INTEGER') token.text = 'bigint'
        else if (token.text === 'REAL') token.text = 'double precision'
      }
      this.#checkIdentifiers()
      this.#dropTableOptions()
    }
  }

  /** Refuses an identifier Postgres would truncate: a truncated table or index name silently merges two objects. */
  #checkIdentifiers(): void {
    for (const token of this.#tokens) {
      if (token.kind !== 'identifier') continue
      const name = token.text.slice(1, -1)
      this.#require(
        Buffer.byteLength(name, 'utf8') <= MAX_IDENTIFIER_BYTES,
        `the identifier "${name}", which is longer than Postgres' ${String(MAX_IDENTIFIER_BYTES)} bytes (it would be ` +
          'truncated silently); shorten the table name or the owner',
      )
    }
  }

  /** Removes `STRICT` and `, WITHOUT ROWID` from a `CREATE TABLE`. */
  #dropTableOptions(): void {
    const all = marks(this.#tokens)
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const mark = all[index] as Mark
      if (isWord(mark.token, 'WITHOUT')) {
        this.#require(isWord(all[index + 1]?.token, 'ROWID'), 'a `WITHOUT` that is not `WITHOUT ROWID`')
        let from = mark.at
        while (from > 0 && this.#tokens[from - 1]?.kind === 'space') from -= 1
        if (isPunct(this.#tokens[from - 1], ',')) {
          from -= 1
          while (from > 0 && this.#tokens[from - 1]?.kind === 'space') from -= 1
        }
        const rowid = all[index + 1] as Mark
        this.#tokens.splice(from, rowid.at - from + rowid.token.text.length)
        continue
      }
      if (isWord(mark.token, 'STRICT')) {
        let from = mark.at
        while (from > 0 && this.#tokens[from - 1]?.kind === 'space') from -= 1
        this.#tokens.splice(from, mark.at - from + 'STRICT'.length)
      }
    }
  }

  /**
   * Nothing SQLite-specific may reach Postgres: every construct that survives here is one this translator did not
   * recognise, and the statement is refused rather than sent.
   */
  assertNoResidue(): void {
    for (const token of this.#tokens) {
      if (token.kind === 'punct' && token.text === '?') {
        throw new UnsupportedSqlError(this.sql, 'a `?` placeholder the translator did not number')
      }
      // `sqlite_master` is *not* refused: the adapter's schema carries a compatibility view of that name, so chord's
      // import check runs unchanged. Every other SQLite-only word means the translator missed a construct.
      if (isWord(token, 'STRICT', 'WITHOUT', 'JSON_EACH', 'JSON_EXTRACT', 'GLOB', 'AUTOINCREMENT')) {
        throw new UnsupportedSqlError(this.sql, `the SQLite-only construct \`${token.text}\``)
      }
      if (isWord(token, 'PRAGMA')) {
        throw new UnsupportedSqlError(this.sql, `the PRAGMA \`${token.text}\``)
      }
    }
  }
}

/** The SQL an `IN (SELECT value FROM l<N> …)` reads `value` as, per the kind of the column it compares with. */
const LIST_CASTS: Readonly<Record<ColumnKind, string | undefined>> = {
  // chord's text order is code point order, the column's `COLLATE "C"`; the CTE's text column has no such collation.
  text: '(value COLLATE "C")',
  bigint: '(value)::bigint',
  smallint: '(value)::smallint',
  double: '(value)::double precision',
  bytea: undefined,
  other: undefined,
}

/** The cast a `json_extract` element needs before it is compared with a column of each kind. */
const JSON_ELEMENT_CASTS: Readonly<Record<ColumnKind, string | undefined>> = {
  text: '',
  bigint: '::bigint',
  smallint: '::smallint',
  double: '::double precision',
  bytea: undefined,
  other: undefined,
}

/**
 * The words a unary `+` can follow: a term starts after each. Anywhere else a `+` has a value on its left and is
 * arithmetic, which Postgres understands as it stands.
 */
const UNARY_PLUS_BEFORE = new Set([
  'LIMIT',
  'WHERE',
  'AND',
  'OR',
  'NOT',
  'ON',
  'HAVING',
  'THEN',
  'ELSE',
  'WHEN',
  'CASE',
  'SELECT',
  'SET',
  'VALUES',
  'IN',
  'BY',
])

/** The Postgres array type each column kind compares as, for `= ANY($n::T[])`. */
const ARRAY_TYPES: Readonly<Record<ColumnKind, string | undefined>> = {
  text: 'text',
  bigint: 'int8',
  smallint: 'int2',
  double: 'float8',
  bytea: 'bytea',
  other: undefined,
}

/**
 * chord binds an `inArray` as one JSON array of SQLite scalars (`toSqlite` turns booleans into 0 and 1). The column's
 * kind decides how each element is read back out of it.
 */
function arrayBinding(json: string, kind: ColumnKind, sql: string): SqliteValue[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new UnsupportedSqlError(sql, `an \`inArray\` whose binding is not JSON: ${json.slice(0, 80)}`)
  }
  if (!Array.isArray(parsed)) throw new UnsupportedSqlError(sql, 'an `inArray` whose binding is not a JSON array')
  return parsed.map((each) => {
    if (kind === 'text') {
      if (typeof each !== 'string') {
        throw new UnsupportedSqlError(sql, `an \`inArray\` on a text column holding a ${typeof each}`)
      }
      return each
    }
    if (typeof each !== 'number') {
      throw new UnsupportedSqlError(sql, `an \`inArray\` on a "${kind}" column holding a ${typeof each}`)
    }
    return each
  })
}

/** A SQL identifier, quoted. */
export function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
