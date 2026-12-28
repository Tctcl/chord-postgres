/**
 * A chord `SqliteDatabase` over node-postgres.
 *
 * chord's store speaks SQLite's dialect through a five-method executor; this module supplies those five methods, plus
 * `transaction` and `close`, on a Postgres pool. The SQL translation lives in `dialect.ts`; what is here is the
 * coupling the contract in `@earendil-works/chord/sqlite` demands:
 *
 * - **One operation at a time.** A transaction holds the queue for its whole callback, so no read can observe a
 *   commit's rows before chord has adopted the commit (`SerialQueue`).
 * - **A writer lock.** `BEGIN` alone does not emulate SQLite's `BEGIN IMMEDIATE`; each transaction also takes a
 *   Postgres advisory lock on the schema, so two stores (or two processes) never interleave a check-then-write.
 * - **Fail closed.** A connection lost mid-flight latches a permanent failure: the store's in-memory id allocator may
 *   be behind a transaction that did commit, so continuing on a fresh connection could reuse an id.
 * - **No transaction nesting.** Calling the database from inside its own transaction callback rejects with a clear
 *   error instead of queueing behind itself forever. The check is scoped to that callback's async context: a statement
 *   another caller issues while a transaction is open is not inside it, and waits its turn on the queue like any other.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { types as pgTypes, Pool } from 'pg'
import type { PoolClient, QueryResult } from 'pg'

import { Catalog } from './catalog.js'
import { quote, translate } from './dialect.js'
import type { TableInfo } from './dialect.js'
import { ClosedError, ConnectionLostError, SchemaTooNewError } from './errors.js'
import { SerialQueue } from './queue.js'

/** How this package's own objects in the Postgres schema are versioned. */
const ADAPTER_SCHEMA_VERSION = 1

/** The adapter's own bookkeeping, kept beside the store's tables rather than inside chord's schema. */
const ADAPTER_TABLE = 'chord_postgres_adapter'

/**
 * `sqlite_master`, as far as chord needs it: `store/import.js` asks whether the store's metadata table already exists.
 * A view rather than a rewrite, so the statement chord generates runs unchanged and searches `current_schema()`.
 */
const SQLITE_MASTER_VIEW = `CREATE OR REPLACE VIEW sqlite_master AS
	SELECT 'table'::text AS type, c.relname::text AS name, c.relname::text AS tbl_name
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'v', 'p')
	UNION ALL
	SELECT 'index'::text AS type, c.relname::text AS name, t.relname::text AS tbl_name
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
		JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
		WHERE n.nspname = current_schema()`

/** What {@link postgresDatabase} takes. */
export interface PostgresDatabaseOptions {
  /** A `postgres://` connection string. Exactly one of `connection` and `pool` is required. */
  readonly connection?: string
  /** An existing pool to borrow connections from. It must be dedicated to this adapter (see the README). */
  readonly pool?: Pool
  /** The Postgres schema the store lives in; created when missing. Defaults to `chord`. */
  readonly schema?: string
  /** The pool's maximum connection count when this adapter creates the pool. Defaults to 4. */
  readonly poolSize?: number
  /** Postgres' `statement_timeout` for every statement this adapter runs, in milliseconds. Defaults to 30000. */
  readonly statementTimeoutMs?: number
}

/** The default schema; a name of its own, so a store never shares `public` with an application's tables. */
export const DEFAULT_SCHEMA = 'chord'
/** The default statement timeout: a hung commit fails the store instead of hanging it for ever. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000

/** How long opening a connection may take: an unreachable server fails the open instead of hanging it. */
const CONNECTION_TIMEOUT_MS = 10_000

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u
const INT8 = 20
const NUMERIC = 1700

/** A `pg` type parser set that turns Postgres' `int8` into a JavaScript number, for the whole connection. */
const TYPE_PARSERS = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if ((format ?? 'text') === 'text' && oid === INT8) {
      return (value: string) => {
        const parsed = Number(value)
        // chord's `int` columns and every seq are safe integers; anything else means a column this adapter does not
        // understand, and silently returning a lossy number would corrupt it.
        if (!Number.isSafeInteger(parsed)) {
          throw new RangeError(`chord-postgres: ${value} is an integer larger than JavaScript can hold exactly`)
        }
        return parsed
      }
    }
    if ((format ?? 'text') === 'text' && oid === NUMERIC) {
      return (value: string) => Number(value)
    }
    return pgTypes.getTypeParser(oid, format ?? 'text')
  },
}

/** Postgres errors that mean the connection is gone (SQLSTATE class 08, plus admin shutdown) or a dead socket. */
const CONNECTION_CODE = /^(08|57P0[123])/u
const CONNECTION_ERRNO = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
])

/** Whether `error` is the connection going away, rather than the statement being wrong. */
export function isConnectionLoss(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = 'code' in error ? error.code : undefined
  if (typeof code === 'string') {
    if (CONNECTION_CODE.test(code) || CONNECTION_ERRNO.has(code)) return true
  }
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return /Connection terminated|connection error and is not queryable|Client was closed|socket hang up|terminating connection/iu.test(
    message,
  )
}

/** A validated integer option. */
function integerOption(name: string, value: number | undefined, fallback: number, min: number): number {
  const chosen = value ?? fallback
  if (!Number.isInteger(chosen) || chosen < min) {
    throw new RangeError(`chord-postgres: ${name} must be an integer >= ${String(min)}, not ${String(chosen)}`)
  }
  return chosen
}

/** The normalized options, once and at the door. */
interface Settings {
  readonly schema: string
  readonly statementTimeoutMs: number
  readonly pool: Pool
  readonly ownsPool: boolean
}

function resolve(options: PostgresDatabaseOptions): Settings {
  if (options.pool === undefined && options.connection === undefined) {
    throw new TypeError('chord-postgres: one of `connection` or `pool` is required')
  }
  if (options.pool !== undefined && options.connection !== undefined) {
    throw new TypeError('chord-postgres: pass either `connection` or `pool`, not both')
  }
  const schema = options.schema ?? DEFAULT_SCHEMA
  if (!SCHEMA_NAME.test(schema)) {
    throw new TypeError(
      `chord-postgres: the schema "${schema}" is not a plain Postgres identifier (letters, digits, "_", "$")`,
    )
  }
  const poolSize = integerOption('poolSize', options.poolSize, 4, 1)
  const statementTimeoutMs = integerOption(
    'statementTimeoutMs',
    options.statementTimeoutMs,
    DEFAULT_STATEMENT_TIMEOUT_MS,
    0,
  )
  if (options.pool !== undefined) {
    return { schema, statementTimeoutMs, pool: options.pool, ownsPool: false }
  }
  const pool = new Pool({
    connectionString: options.connection,
    max: poolSize,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  })
  return { schema, statementTimeoutMs, pool, ownsPool: true }
}

/**
 * What a call made inside a transaction callback knows about it: which database's transaction it is, and whether that
 * callback is still running. Scoped with `AsyncLocalStorage` rather than held on the database, so it describes the
 * caller's async context and not the whole process: a concurrent read from another request is not inside the
 * transaction, however long the transaction stays open.
 */
interface TransactionScope {
  readonly database: PostgresDatabase
  active: boolean
}

/** The transaction whose callback the current async context runs in, if any. */
const TRANSACTION_CONTEXT = new AsyncLocalStorage<TransactionScope>()

/** The value `pg` binds for one of chord's values (or an array the translator built from one). */
function bind(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Uint8Array) return Buffer.from(value)
  return value
}

/** One transaction's executor: everything checks that its callback is still running. */
class TransactionExecutor implements SqliteExecutor {
  readonly #database: PostgresDatabase
  readonly #client: PoolClient
  readonly #scope: TransactionScope

  constructor(database: PostgresDatabase, client: PoolClient, scope: TransactionScope) {
    this.#database = database
    this.#client = client
    this.#scope = scope
  }

  #assertActive(): void {
    if (!this.#scope.active) throw new ClosedError('this transaction handle is no longer active')
  }

  async exec(sql: string): Promise<void> {
    this.#assertActive()
    await this.#database.execOn(this.#client, sql)
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.#assertActive()
    await this.#database.runOn(this.#client, sql, params)
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.#assertActive()
    return this.#database.runCountedOn(this.#client, sql, params)
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.#assertActive()
    const rows = await this.#database.allOn<T>(this.#client, sql, params)
    return rows[0]
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.#assertActive()
    return this.#database.allOn<T>(this.#client, sql, params)
  }
}

/**
 * A chord `SqliteDatabase` on Postgres. Create it with {@link postgresDatabase}, which creates the schema and the
 * adapter's own objects; `close` ends the pool this adapter created (a borrowed pool is left open).
 */
export class PostgresDatabase implements SqliteDatabase {
  readonly #settings: Settings
  readonly #queue = new SerialQueue()
  readonly #catalog = new Catalog()
  readonly #initialized = new WeakSet<PoolClient>()
  /**
   * Hears a connection die while it is handed out. `pg` reports that on the client, where the pool listens only while
   * the client is idle, and Node ends the process on an `'error'` event nobody hears.
   */
  readonly #onClientError = (error: unknown): void => {
    this.#latch(error)
  }
  #failure: ConnectionLostError | undefined
  #closed = false

  private constructor(settings: Settings) {
    this.#settings = settings
    // `pg` re-emits an idle connection's death on the pool, and Node treats an unhandled `'error'` event as fatal. It is
    // the earliest warning that a connection is gone — one that no call is waiting on — so it latches the failure too:
    // the alternative is a pool that silently replaces the connection the store's id allocator may already be behind.
    settings.pool.on('error', this.#onClientError)
  }

  /** The Postgres schema this database's tables live in. */
  get schema(): string {
    return this.#settings.schema
  }

  /** Opens the schema (creating it when missing) and returns the adapter. */
  static async open(options: PostgresDatabaseOptions): Promise<PostgresDatabase> {
    const settings = resolve(options)
    const database = new PostgresDatabase(settings)
    try {
      await database.#prepare()
      return database
    } catch (error) {
      await database.#end().catch(() => undefined)
      throw error
    }
  }

  // ---------------------------------------------------------------- schema

  /** Creates the schema, the adapter's own bookkeeping and the compatibility view, in one transaction. */
  async #prepare(): Promise<void> {
    const { schema } = this.#settings
    const client = await this.#connect()
    try {
      await this.#initialize(client)
      await client.query(
        [
          'BEGIN',
          `SELECT pg_advisory_xact_lock(hashtextextended('chord-postgres-open:${schema}', 0))`,
          `CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`,
          `CREATE TABLE IF NOT EXISTS ${ADAPTER_TABLE} (
            singleton smallint PRIMARY KEY CHECK (singleton = 1),
            version bigint NOT NULL CHECK (version >= 0)
          )`,
          `INSERT INTO ${ADAPTER_TABLE} (singleton, version) VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING`,
          SQLITE_MASTER_VIEW,
        ].join(';\n') + ';',
      )
      const version = await client.query<{ version: string; encoding: string }>(
        `SELECT version, current_setting('server_encoding') AS encoding FROM ${ADAPTER_TABLE} WHERE singleton = 1`,
        [],
      )
      // The dialect layer answers chord's own encoding check with a constant, so the real one is checked here.
      const encoding = version.rows[0]?.encoding
      if (encoding !== 'UTF8') {
        throw new Error(`chord-postgres: the database's server encoding is ${String(encoding)}, not UTF8`)
      }
      const found = Number(version.rows[0]?.version ?? 0)
      if (found > ADAPTER_SCHEMA_VERSION) {
        throw new SchemaTooNewError(found, ADAPTER_SCHEMA_VERSION)
      }
      if (found < ADAPTER_SCHEMA_VERSION) {
        // Version 1 is the view above; a later version appends its statements here.
        await client.query(`UPDATE ${ADAPTER_TABLE} SET version = $1 WHERE singleton = 1`, [ADAPTER_SCHEMA_VERSION])
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      this.#latchIfConnectionLoss(error)
      throw error
    } finally {
      this.#release(client)
    }
  }

  // ------------------------------------------------------------ connections

  /** Hands a client back, and destroys it instead once the failure has latched: a dead socket must not be parked. */
  #release(client: PoolClient): void {
    client.release(this.#failure !== undefined)
    // After `release`, which puts the pool's own listener back: the client is never without one.
    client.removeListener('error', this.#onClientError)
  }

  /** A client whose `search_path` and `statement_timeout` this adapter has set. */
  async #connect(): Promise<PoolClient> {
    this.#assertUsable()
    let client: PoolClient
    try {
      client = await this.#settings.pool.connect()
      client.on('error', this.#onClientError)
    } catch (error) {
      this.#latchIfConnectionLoss(error)
      throw error
    }
    try {
      await this.#initialize(client)
      return client
    } catch (error) {
      this.#latchIfConnectionLoss(error)
      this.#release(client)
      throw error
    }
  }

  /**
   * Sets the session up once per connection. `search_path` is what makes chord's unqualified table names land in this
   * adapter's schema, so it is not optional; it is also why a borrowed pool must be this adapter's alone.
   */
  async #initialize(client: PoolClient): Promise<void> {
    if (this.#initialized.has(client)) return
    const statements = [`SET search_path TO ${quote(this.#settings.schema)}`]
    if (this.#settings.statementTimeoutMs > 0) {
      statements.push(`SET statement_timeout = ${String(this.#settings.statementTimeoutMs)}`)
    }
    await client.query(`${statements.join('; ')};`)
    this.#initialized.add(client)
  }

  // ---------------------------------------------------------------- state

  #assertUsable(): void {
    if (this.#failure !== undefined) throw this.#failure
    if (this.#closed) throw new ClosedError('the database is closed')
    // Only a call the transaction's own callback makes is inside that transaction; another caller's statement would
    // wait on the queue and finish after the commit, so refusing it would fail work the contract allows.
    const scope = TRANSACTION_CONTEXT.getStore()
    if (scope !== undefined && scope.database === this && scope.active) {
      throw new ClosedError(
        'a statement was issued on the database inside its own transaction; use the transaction handle it passed',
      )
    }
  }

  /** Latches a permanent failure when `error` means the connection is gone. */
  #latchIfConnectionLoss(error: unknown): void {
    if (isConnectionLoss(error)) this.#latch(error)
  }

  /** Latches a permanent failure; the first one stays. */
  #latch(error: unknown): void {
    if (this.#failure !== undefined) return
    this.#failure = new ConnectionLostError(this.#settings.schema, error)
    // A replaced connection's cached table descriptions could belong to a database someone else has since migrated.
    this.#catalog.clear()
  }

  /** Runs one operation on a borrowed client, releasing it however it settles. */
  async #withClient<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#connect()
    try {
      return await operation(client)
    } catch (error) {
      this.#latchIfConnectionLoss(error)
      throw this.#failure ?? error
    } finally {
      this.#release(client)
    }
  }

  /** The statement runner the catalogue asks through: the statement's own client, never a second connection. */
  #lookupOn(client: PoolClient) {
    return async (table: string): Promise<TableInfo | undefined> =>
      this.#catalog.table(table, async (sql, params) => {
        const result = await client.query(sql, [...params])
        return result.rows as Record<string, unknown>[]
      })
  }

  // ------------------------------------------------------------- executor

  /** Forgets cached table descriptions after a statement that changes them. */
  #afterStatement(sql: string): void {
    if (/^\s*(CREATE|ALTER|DROP)\s+TABLE/iu.test(sql)) this.#catalog.clear()
  }

  /** The translated statement, plus the catalogue lookup it needed. */
  async #translate(client: PoolClient, sql: string, params: readonly SqliteValue[]) {
    return await translate(sql, params, this.#lookupOn(client))
  }

  /**
   * chord's probe for its own schema, answered without letting it fail.
   *
   * `store/schema.js` reads its metadata through a statement that joins `pragma_encoding` and catches the error to mean
   * "this database holds no store" — which works on SQLite, where a failed statement leaves the transaction usable, but
   * not on Postgres, where any error aborts the transaction it runs in. During `importStore` that probe *is* the
   * transaction's first statement, so failing it would fail the import. The probe only ever asks "is the store here?",
   * so a store that is not there is answered with no row — the same thing chord's `catch` produces.
   */
  async #schemaProbe(client: PoolClient, sql: string): Promise<string | undefined> {
    if (!/pragma_encoding/iu.test(sql)) return undefined
    const run = async (statement: string, params: readonly unknown[]) =>
      (await client.query(statement, [...params])).rows as Record<string, unknown>[]
    const lookup = async (table: string) => await this.#catalog.table(table, run)
    if ((await lookup('chord_store_schema')) !== undefined && (await lookup('chord_meta')) !== undefined) {
      return undefined
    }
    return 'SELECT 1 WHERE false'
  }

  /** Runs a statement on `client` and returns its result. */
  async #statementOn(
    client: PoolClient,
    sql: string,
    params: readonly SqliteValue[],
  ): Promise<QueryResult<Record<string, unknown>>> {
    this.#afterStatement(sql)
    const probe = await this.#schemaProbe(client, sql)
    if (probe !== undefined) return await client.query({ text: probe, types: TYPE_PARSERS })
    const translated = await this.#translate(client, sql, params)
    const result = await client.query({
      text: translated.text,
      values: translated.params.map(bind),
      types: TYPE_PARSERS,
    })
    return result as QueryResult<Record<string, unknown>>
  }

  /** `exec` on one client: no bindings, possibly several statements, so the simple protocol. */
  async execOn(client: PoolClient, sql: string): Promise<void> {
    if (sql.trim() === '') return
    this.#afterStatement(sql)
    const translated = await translate(sql, [], this.#lookupOn(client))
    await client.query(translated.text)
  }

  async runOn(client: PoolClient, sql: string, params: readonly SqliteValue[]): Promise<void> {
    await this.#statementOn(client, sql, params)
  }

  async runCountedOn(client: PoolClient, sql: string, params: readonly SqliteValue[]): Promise<number> {
    const result = await this.#statementOn(client, sql, params)
    return result.rowCount ?? 0
  }

  async allOn<T extends object>(client: PoolClient, sql: string, params: readonly SqliteValue[]): Promise<T[]> {
    const result = await this.#statementOn(client, sql, params)
    return result.rows as T[]
  }

  async exec(sql: string): Promise<void> {
    this.#assertUsable()
    await this.#queue.run(() => this.#withClient((client) => this.execOn(client, sql)))
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.#assertUsable()
    await this.#queue.run(() => this.#withClient((client) => this.runOn(client, sql, params)))
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.#assertUsable()
    return this.#queue.run(() => this.#withClient((client) => this.runCountedOn(client, sql, params)))
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.#assertUsable()
    return this.#queue.run(() =>
      this.#withClient(async (client) => (await this.allOn<T>(client, sql, params))[0]),
    )
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.#assertUsable()
    return this.#queue.run(() => this.#withClient((client) => this.allOn<T>(client, sql, params)))
  }

  /**
   * Runs `callback` in one Postgres transaction, holding the queue for its whole life.
   *
   * The advisory lock taken right after `BEGIN` is what SQLite's `BEGIN IMMEDIATE` gives chord for free: one writer at
   * a time over this schema, so a check-then-write cannot interleave with another store's commit. When the callback
   * rejects the transaction is rolled back and that same error is rethrown; a rollback that fails as well is reported
   * as an `AggregateError`, as the contract requires.
   */
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    this.#assertUsable()
    return this.#queue.hold(async () => {
      this.#assertUsable()
      const client = await this.#connect()
      const scope: TransactionScope = { database: this, active: true }
      try {
        await client.query(
          `BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('chord-postgres:${this.#settings.schema}', 0));`,
        )
        const transaction = new TransactionExecutor(this, client, scope)
        let result: T
        try {
          // The callback runs in its own async context, which is what makes 'inside its own transaction' a property of
          // the caller rather than of the database object.
          result = await TRANSACTION_CONTEXT.run(scope, () => callback(transaction))
        } catch (error) {
          scope.active = false
          try {
            await client.query('ROLLBACK')
          } catch (rollbackError) {
            this.#latchIfConnectionLoss(rollbackError)
            throw new AggregateError(
              [error, rollbackError],
              'chord-postgres: the transaction failed and its rollback failed too',
            )
          }
          this.#latchIfConnectionLoss(error)
          throw error
        }
        scope.active = false
        const committed = await client.query('COMMIT')
        // Postgres answers COMMIT with a successful ROLLBACK when a statement in the transaction had failed. Reporting
        // that as stored would lose the writes silently.
        if (committed.command !== 'COMMIT') {
          throw new Error(
            'chord-postgres: Postgres rolled the transaction back at COMMIT, because a statement in it had failed',
          )
        }
        return result
      } catch (error) {
        this.#latchIfConnectionLoss(error)
        throw this.#failure ?? error
      } finally {
        scope.active = false
        this.#release(client)
      }
    })
  }

  // ---------------------------------------------------------------- close

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#queue.hold(() => this.#end())
  }

  async #end(): Promise<void> {
    this.#catalog.clear()
    if (!this.#settings.ownsPool) return
    try {
      await this.#settings.pool.end()
    } catch (error) {
      if (!isConnectionLoss(error)) throw error
    }
  }
}

/**
 * Opens a Postgres-backed chord `SqliteDatabase`: the schema (created when missing), the adapter's own objects and the
 * pool. A connection string is enough; a host that already has a pool can hand it over instead.
 */
export async function postgresDatabase(options: PostgresDatabaseOptions): Promise<PostgresDatabase> {
  return PostgresDatabase.open(options)
}
