/**
 * A chord `SqliteDatabase` over node-postgres.
 *
 * chord's store speaks SQLite's dialect through a five-method executor; this module supplies those five methods, plus
 * `transaction` and `close`, on a Postgres connection. The SQL translation lives in `dialect.ts`; what is here is the
 * coupling the contract in `@earendil-works/chord/sqlite` demands:
 *
 * - **One owner per schema.** chord's store keeps its last seq and its id allocator in memory, so a second store on the
 *   same schema would hand out the same ids. Opening takes a session-level advisory lock and refuses when it is held.
 * - **One connection.** The lock and every statement share it, so whoever loses the lock has lost the means to write
 *   with it. A lock on a connection of its own could die alone and leave two owners writing.
 * - **One operation at a time.** A transaction holds the queue for its whole callback, so no read can observe a
 *   commit's rows before chord has adopted the commit (`SerialQueue`).
 * - **A writer lock.** `BEGIN` alone does not emulate SQLite's `BEGIN IMMEDIATE`; each transaction also takes a
 *   Postgres advisory lock on the schema. Versions before the owner lock know only this one, so it stays.
 * - **Fail closed.** A connection lost mid-flight latches a permanent failure: the store's in-memory id allocator may
 *   be behind a transaction that did commit, so continuing on a fresh connection could reuse an id.
 * - **No transaction nesting.** Calling the database from inside its own transaction callback rejects with a clear
 *   error instead of queueing behind itself forever. The check is scoped to that callback's async context: a statement
 *   another caller issues while a transaction is open is not inside it, and waits its turn on the queue like any other.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { Client, types as pgTypes } from 'pg'
import type { ClientBase, Pool, QueryResult } from 'pg'

import { Catalog } from './catalog.js'
import { quote, translate } from './dialect.js'
import type { TableInfo } from './dialect.js'
import { ClosedError, ConnectionLostError, SchemaTooNewError, StoreInUseError } from './errors.js'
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
  /** An existing pool to take one connection from. The adapter keeps that connection until `close`. */
  readonly pool?: Pool
  /** The Postgres schema the store lives in; created when missing. Defaults to `chord`. */
  readonly schema?: string
  /**
   * How long to wait for another store to let go of the schema, in milliseconds, before `StoreInUseError`. Defaults to
   * 0: refuse at once. A restart that overlaps the old process briefly wants a few seconds here.
   */
  readonly waitForOwnerMs?: number
  /**
   * Opens the store to look at it beside its owner: no ownership is taken, and Postgres refuses every write. The store
   * must exist already. Defaults to false.
   */
  readonly readOnly?: boolean
  /**
   * Called once when the connection is lost after a successful open, also while nothing is running on it. The database
   * is unusable from then on; close what runs on it and open again (see the recovery recipe in the docs).
   */
  readonly onConnectionLost?: (error: ConnectionLostError) => void
  /** How long opening the connection may take, in milliseconds, with `connection`. Defaults to 10000; 0 waits forever. */
  readonly connectionTimeoutMs?: number
  /** Postgres' `statement_timeout` for every statement this adapter runs, in milliseconds. Defaults to 30000. */
  readonly statementTimeoutMs?: number
}

/** The default schema; a name of its own, so a store never shares `public` with an application's tables. */
export const DEFAULT_SCHEMA = 'chord'
/** The default statement timeout: a hung commit fails the store instead of hanging it for ever. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000

/** The default connection timeout: an unreachable server fails the open instead of hanging it. */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000

/** How often a waiting open asks for the ownership again. */
const OWNER_POLL_MS = 250

/**
 * Session settings for a connection that is held for the store's whole life. The server must notice within about a
 * minute and a half that the owner's host is gone, or its lock would keep a replacement out for as long as the operating system
 * keeps trying: on Linux two hours on a quiet connection (the keepalives), about 15 minutes with an answer on the wire
 * (`tcp_user_timeout`). And it must not end the session for being idle.
 */
const SESSION_SETTINGS = [
  'SET tcp_keepalives_idle = 30',
  'SET tcp_keepalives_interval = 10',
  'SET tcp_keepalives_count = 3',
  'SET tcp_user_timeout = 60000',
  'SET idle_session_timeout = 0',
]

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

/** Whether Postgres refused a statement for lack of privilege (SQLSTATE 42501). */
function isInsufficientPrivilege(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '42501'
}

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
  readonly waitForOwnerMs: number
  readonly readOnly: boolean
  readonly onConnectionLost: ((error: ConnectionLostError) => void) | undefined
  /** Opens the one connection this database runs on. */
  readonly connect: () => Promise<Connection>
}

/** The database's connection, and how to let go of it. */
interface Connection {
  readonly client: ClientBase
  readonly release: () => Promise<void>
}

/** A connection of this adapter's own. */
async function connectTo(
  connectionString: string,
  connectionTimeoutMillis: number,
  onError: (error: unknown) => void,
): Promise<Connection> {
  const client = new Client({ connectionString, connectionTimeoutMillis, keepAlive: true })
  client.on('error', onError)
  await client.connect()
  return { client, release: async () => await client.end() }
}

/** A connection out of the host's pool. */
async function borrowFrom(pool: Pool, onError: (error: unknown) => void): Promise<Connection> {
  const client = await pool.connect()
  client.on('error', onError)
  return {
    client,
    release: async () => {
      // Destroyed rather than handed back: the session carries this adapter's `search_path`, which the host's own
      // queries must never run under.
      client.release(true)
      client.removeListener('error', onError)
    },
  }
}

function resolve(options: PostgresDatabaseOptions, onError: (error: unknown) => void): Settings {
  const { connection, pool } = options
  const schema = options.schema ?? DEFAULT_SCHEMA
  if (!SCHEMA_NAME.test(schema)) {
    throw new TypeError(
      `chord-postgres: the schema "${schema}" is not a plain Postgres identifier (letters, digits, "_", "$")`,
    )
  }
  const statementTimeoutMs = integerOption(
    'statementTimeoutMs',
    options.statementTimeoutMs,
    DEFAULT_STATEMENT_TIMEOUT_MS,
    0,
  )
  const waitForOwnerMs = integerOption('waitForOwnerMs', options.waitForOwnerMs, 0, 0)
  const connectionTimeoutMs = integerOption(
    'connectionTimeoutMs',
    options.connectionTimeoutMs,
    DEFAULT_CONNECTION_TIMEOUT_MS,
    0,
  )
  const shared = {
    schema,
    statementTimeoutMs,
    waitForOwnerMs,
    readOnly: options.readOnly ?? false,
    onConnectionLost: options.onConnectionLost,
  }
  if (pool !== undefined && connection !== undefined) {
    throw new TypeError('chord-postgres: pass either `connection` or `pool`, not both')
  }
  if (pool !== undefined) return { ...shared, connect: async () => await borrowFrom(pool, onError) }
  if (connection !== undefined) {
    return { ...shared, connect: async () => await connectTo(connection, connectionTimeoutMs, onError) }
  }
  throw new TypeError('chord-postgres: one of `connection` or `pool` is required')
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
  readonly #client: ClientBase
  readonly #scope: TransactionScope

  constructor(database: PostgresDatabase, client: ClientBase, scope: TransactionScope) {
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
 * adapter's own objects; `close` ends the connection (a pool it came from is left open).
 */
export class PostgresDatabase implements SqliteDatabase {
  readonly #settings: Settings
  readonly #queue = new SerialQueue()
  readonly #catalog = new Catalog()
  /** The one connection, from `open` to `close`. */
  #connection: Connection | undefined
  /** The server process behind the connection, which holds the owner lock. */
  #backendPid: number | undefined
  #failure: ConnectionLostError | undefined
  /** Set once `open` has succeeded; a failure before that is the open's to report. */
  #opened = false
  #closed = false

  private constructor(options: PostgresDatabaseOptions) {
    // `pg` reports a dead connection as an `'error'` event on the client, and Node ends the process on one nobody
    // hears. It is also the earliest warning there is, one that no call is waiting on.
    this.#settings = resolve(options, (error) => {
      this.#latch(error)
    })
  }

  /** The Postgres schema this database's tables live in. */
  get schema(): string {
    return this.#settings.schema
  }

  /** Connects, takes the ownership of the schema (creating it when missing) and returns the adapter. */
  static async open(options: PostgresDatabaseOptions): Promise<PostgresDatabase> {
    const database = new PostgresDatabase(options)
    try {
      database.#connection = await database.#settings.connect()
      const { client } = database.#connection
      await database.#startSession(client)
      if (database.#settings.readOnly) {
        await database.#checkStore(client)
      } else {
        await database.#takeOwnership(client)
        await database.#prepare(client)
      }
      database.#assertUsable()
      database.#opened = true
      return database
    } catch (error) {
      await database.close().catch(() => undefined)
      throw error
    }
  }

  // ---------------------------------------------------------------- schema

  /**
   * Sets the session up. `search_path` is what makes chord's unqualified table names land in this adapter's schema, so
   * it is not optional.
   */
  async #startSession(client: ClientBase): Promise<void> {
    const { schema, statementTimeoutMs, readOnly } = this.#settings
    const statements = [
      `SET search_path TO ${quote(schema)}`,
      `SET statement_timeout = ${String(statementTimeoutMs)}`,
      ...SESSION_SETTINGS,
    ]
    if (readOnly) statements.push('SET default_transaction_read_only = on')
    await client.query(`${statements.join('; ')};`)
    const session = await client.query<{ pid: number; encoding: string }>(
      "SELECT pg_backend_pid() AS pid, current_setting('server_encoding') AS encoding",
    )
    this.#backendPid = session.rows[0]?.pid
    // The dialect layer answers chord's own encoding check with a constant, so the real one is checked here.
    const encoding = session.rows[0]?.encoding
    if (encoding !== 'UTF8') {
      throw new Error(`chord-postgres: the database's server encoding is ${String(encoding)}, not UTF8`)
    }
  }

  /** The owner lock's key. Keep it stable across releases: an old and a new version must refuse each other. */
  get #ownerKey(): string {
    return `hashtextextended('chord-postgres-owner:${this.#settings.schema}', 0)`
  }

  /** Takes the schema's owner lock for the life of the session, waiting for another owner as long as it may. */
  async #takeOwnership(client: ClientBase): Promise<void> {
    // A session may take its own lock again. Behind a transaction pooler two stores can share one server session, and
    // the second would be told it owns the schema; a lock that is there before we asked gives that away.
    const held = await client.query<{ held: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks
         WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objsubid = 1
           AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
           AND ((classid::bigint << 32) | objid::bigint) = ${this.#ownerKey}
       ) AS held`,
    )
    if (held.rows[0]?.held === true) throw new StoreInUseError(this.#settings.schema)
    const deadline = Date.now() + this.#settings.waitForOwnerMs
    for (;;) {
      const lock = await client.query<{ owned: boolean }>(`SELECT pg_try_advisory_lock(${this.#ownerKey}) AS owned`)
      if (lock.rows[0]?.owned === true) return
      const left = deadline - Date.now()
      if (left <= 0) throw new StoreInUseError(this.#settings.schema)
      await new Promise((wake) => setTimeout(wake, Math.min(left, OWNER_POLL_MS)))
    }
  }

  /** Creates the schema when missing, the adapter's own bookkeeping and the compatibility view, in one transaction. */
  async #prepare(client: ClientBase): Promise<void> {
    const { schema } = this.#settings
    // Postgres checks CREATE on the database before it looks whether the schema exists, so `CREATE SCHEMA IF NOT
    // EXISTS` refused a role that may only work inside a schema an admin already created. Ask first, create only when
    // missing; the owner lock is already held, so two processes opening a new schema still cannot both create it.
    const found = await client.query<{ exists: boolean; role: string }>(
      `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS exists, current_user AS role`,
      [schema],
    )
    const exists = found.rows[0]?.exists === true
    const role = found.rows[0]?.role ?? 'the role'
    const statements = ['BEGIN']
    if (!exists) statements.push(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`)
    statements.push(
      `CREATE TABLE IF NOT EXISTS ${ADAPTER_TABLE} (
          singleton smallint PRIMARY KEY CHECK (singleton = 1),
          version bigint NOT NULL CHECK (version >= 0)
        )`,
      `INSERT INTO ${ADAPTER_TABLE} (singleton, version) VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING`,
      SQLITE_MASTER_VIEW,
    )
    try {
      await client.query(statements.join(';\n') + ';')
    } catch (error) {
      if (!exists && isInsufficientPrivilege(error)) {
        throw new Error(
          `chord-postgres: the schema "${schema}" does not exist and the role "${role}" may not create it; ask an admin to create it and grant USAGE and CREATE on it to the role: CREATE SCHEMA ${quote(schema)}; GRANT USAGE, CREATE ON SCHEMA ${quote(schema)} TO ${quote(role)};`,
          { cause: error },
        )
      }
      throw error
    }
    // A failure from here on closes the connection, which rolls the transaction back.
    if ((await this.#adapterVersion(client)) < ADAPTER_SCHEMA_VERSION) {
      // Version 1 is the view above; a later version appends its statements here.
      await client.query(`UPDATE ${ADAPTER_TABLE} SET version = $1 WHERE singleton = 1`, [ADAPTER_SCHEMA_VERSION])
    }
    await client.query('COMMIT')
  }

  /** A read-only open creates nothing, so what it is to show must be there. */
  async #checkStore(client: ClientBase): Promise<void> {
    const found = await client.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [ADAPTER_TABLE])
    if (found.rows[0]?.found !== true) {
      throw new Error(`chord-postgres: the schema "${this.#settings.schema}" holds no store to open read-only`)
    }
    await this.#adapterVersion(client)
  }

  /** The version of the adapter's own objects; one newer than this package knows is refused. */
  async #adapterVersion(client: ClientBase): Promise<number> {
    const version = await client.query<{ version: string }>(
      `SELECT version FROM ${ADAPTER_TABLE} WHERE singleton = 1`,
    )
    const found = Number(version.rows[0]?.version ?? 0)
    if (found > ADAPTER_SCHEMA_VERSION) throw new SchemaTooNewError(found, ADAPTER_SCHEMA_VERSION)
    return found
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
    if (this.#opened && !this.#closed) this.#settings.onConnectionLost?.(this.#failure)
  }

  /** Runs one operation on the connection, when its turn comes. */
  async #onConnection<T>(operation: (client: ClientBase) => Promise<T>): Promise<T> {
    this.#assertUsable()
    return await this.#queue.run(async () => {
      // The connection may have died while the operation waited for its turn.
      if (this.#failure !== undefined) throw this.#failure
      if (this.#connection === undefined) throw new ClosedError('the database is closed')
      try {
        return await operation(this.#connection.client)
      } catch (error) {
        this.#latchIfConnectionLoss(error)
        throw this.#failure ?? error
      }
    })
  }

  /** The statement runner the catalogue asks through: the statement's own client, never a second connection. */
  #lookupOn(client: ClientBase) {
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
  async #translate(client: ClientBase, sql: string, params: readonly SqliteValue[]) {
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
  async #schemaProbe(client: ClientBase, sql: string): Promise<string | undefined> {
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
    client: ClientBase,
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
  async execOn(client: ClientBase, sql: string): Promise<void> {
    if (sql.trim() === '') return
    this.#afterStatement(sql)
    const translated = await translate(sql, [], this.#lookupOn(client))
    await client.query(translated.text)
  }

  async runOn(client: ClientBase, sql: string, params: readonly SqliteValue[]): Promise<void> {
    await this.#statementOn(client, sql, params)
  }

  async runCountedOn(client: ClientBase, sql: string, params: readonly SqliteValue[]): Promise<number> {
    const result = await this.#statementOn(client, sql, params)
    return result.rowCount ?? 0
  }

  async allOn<T extends object>(client: ClientBase, sql: string, params: readonly SqliteValue[]): Promise<T[]> {
    const result = await this.#statementOn(client, sql, params)
    return result.rows as T[]
  }

  async exec(sql: string): Promise<void> {
    await this.#onConnection((client) => this.execOn(client, sql))
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    await this.#onConnection((client) => this.runOn(client, sql, params))
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.#onConnection((client) => this.runCountedOn(client, sql, params))
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.#onConnection(async (client) => (await this.allOn<T>(client, sql, params))[0])
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.#onConnection((client) => this.allOn<T>(client, sql, params))
  }

  /**
   * Runs `callback` in one Postgres transaction, holding the queue for its whole life.
   *
   * When the callback rejects the transaction is rolled back and that same error is rethrown; a rollback that fails as
   * well is reported as an `AggregateError`, as the contract requires.
   */
  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return await this.#onConnection(async (client) => {
      const scope: TransactionScope = { database: this, active: true }
      let result: T
      try {
        await this.#begin(client)
        const transaction = new TransactionExecutor(this, client, scope)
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
    })
  }

  /** Begins a transaction in one round trip: the owner's with the writer lock, a viewer's on one snapshot. */
  async #begin(client: ClientBase): Promise<void> {
    if (this.#settings.readOnly) {
      // The owner commits meanwhile, and several reads must not straddle its commit.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return
    }
    const begun: unknown = await client.query(
      `BEGIN; SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('chord-postgres:${this.#settings.schema}', 0));`,
    )
    // Several statements in one query answer with one result each, which `pg`'s types do not say.
    const [, locked] = begun as [QueryResult, QueryResult<{ pid: number }>]
    const pid = locked.rows[0]?.pid
    if (pid !== this.#backendPid) {
      this.#latch(
        new Error(
          'another server process answered, so the schema is no longer locked; a transaction pooler such as PgBouncer cannot be used, connect directly or through a session pool',
        ),
      )
      throw this.#failure
    }
  }

  // ---------------------------------------------------------------- close

  /** Lets go of the schema and the connection, after everything already queued. Works on a failed database too. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#queue.run(async () => {
      this.#catalog.clear()
      const connection = this.#connection
      this.#connection = undefined
      if (connection === undefined) return
      try {
        // Ending the session frees the lock as well, but only once the server gets to it: a store opened right after
        // this close must find the schema free.
        if (this.#failure === undefined && !this.#settings.readOnly) {
          await connection.client.query(`ROLLBACK; SELECT pg_advisory_unlock(${this.#ownerKey});`)
        }
      } catch {
        // The end of the session below is what counts.
      } finally {
        await connection.release()
      }
    })
  }
}

/**
 * Opens a Postgres-backed chord `SqliteDatabase`: the connection, the ownership of the schema (created when missing)
 * and the adapter's own objects. A connection string is enough; a host that already has a pool can hand it over instead.
 * Rejects with `StoreInUseError` when another store has the schema open.
 */
export async function postgresDatabase(options: PostgresDatabaseOptions): Promise<PostgresDatabase> {
  return PostgresDatabase.open(options)
}
