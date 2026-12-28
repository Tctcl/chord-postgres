/**
 * `chord-postgres`: a PostgreSQL backend for chord's store, and through it for pi-durable.
 *
 * chord's store runs on a `SqliteDatabase` — five async SQL methods plus `transaction` and `close` — which is how the
 * Cloudflare Durable Object backend is plugged in too. This package supplies that interface over node-postgres, so
 * chord apps get their declared tables, documents, outbox and export/import on Postgres, and pi-durable gets a
 * `Storage` (`chord-postgres/pi-durable`) without a line of its own code changing.
 *
 * ```ts
 * import { postgresBackend, openPostgresStore } from 'chord-postgres'
 * import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
 *
 * const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, BACKGROUND_CONTEXT)
 * ```
 */
import type { Backend } from '@earendil-works/chord'
import { sqliteBackend } from '@earendil-works/chord'
import type { Context } from '@earendil-works/chord/context'
import { openStore } from '@earendil-works/chord'

import type { PostgresDatabaseOptions } from './database.js'
import { postgresDatabase } from './database.js'

export {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_SCHEMA,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  PostgresDatabase,
  postgresDatabase,
} from './database.js'
export type { PostgresDatabaseOptions } from './database.js'
export { CONSTRUCTS, UnsupportedSqlError } from './dialect.js'
export type { ColumnKind, TableInfo } from './dialect.js'
export { ClosedError, ConnectionLostError, SchemaTooNewError, StoreInUseError } from './errors.js'
export { isConnectionLoss } from './database.js'

/** What {@link openPostgresStore} takes: the database's options and the store's. */
export interface PostgresStoreOptions extends PostgresDatabaseOptions {
  /** Turns the store's outbox on (`true`) or off (`false`); omitted, the persisted setting stays. */
  readonly outbox?: boolean
}

/** The store `openStore` returns, named through the function so this package follows chord's own type. */
export type PostgresStore = Awaited<ReturnType<typeof openStore>>

/**
 * A chord backend over Postgres, ready for `openStore` or `importStore`.
 *
 * `openStore` (and `importStore`) close the backend they are given, so a store opened this way owns its connection:
 * there is nothing else to close.
 */
export async function postgresBackend(options: PostgresDatabaseOptions): Promise<Backend> {
  return sqliteBackend(await postgresDatabase(options))
}

/**
 * Opens a chord store on Postgres: the store's own schema, then chord's `openStore` on top of it.
 *
 * `close` the store (not this package) when the app is done; that closes the backend and with it the connection.
 */
export async function openPostgresStore(
  options: PostgresStoreOptions,
  context: Context,
): Promise<PostgresStore> {
  const database = await postgresDatabase(options)
  const backend = sqliteBackend(database)
  try {
    return options.outbox === undefined
      ? await openStore(backend, context)
      : await openStore(backend, context, { outbox: options.outbox })
  } catch (error) {
    // `openStore` closes the backend on a failure itself (chord's rule 12); closing twice is idempotent, and a
    // connection left open would keep the process alive.
    await database.close().catch(() => undefined)
    throw error
  }
}
