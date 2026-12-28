/**
 * Shared wiring for the Postgres-backed suites.
 *
 * Every test file gets its own Postgres schema (`c_<random>`), dropped when the file is done, so the suites can share
 * one database with anything else on the server and leave nothing behind. `DATABASE_URL` points the suites at a
 * server; without it they run against the local convention below.
 */
import { randomBytes } from 'node:crypto'

import type { HarnessOptions } from '@earendil-works/pi-durable'
import { Pool } from 'pg'

/**
 * Where the suites run when `DATABASE_URL` is not set: the disposable container documented in CONTRIBUTING.md, on a port
 * and database name of this package's own, so it never shares a database with another project.
 */
export const DEFAULT_DATABASE_URL = 'postgres://test:test@127.0.0.1:55501/chord_test'

/** A model catalogue for a Harness that makes no model request: opening one only binds the catalogue's methods. */
export const noModels = new Proxy({}, { get: () => () => undefined }) as unknown as HarnessOptions['models']

/** The connection string the suites use. */
export function databaseUrl(): string {
  return process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL
}

/** A schema name nothing else uses: short, lowercase and a plain identifier, so it needs no quoting issues. */
export function uniqueSchema(prefix = 'c'): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

/** Drops a schema and everything in it. Silent when it is already gone. */
export async function dropSchema(schema: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl(), max: 1 })
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  } finally {
    await pool.end()
  }
}

/** Runs one statement on its own connection, outside any adapter: for assertions about the database itself. */
export async function rawQuery<T extends Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const pool = new Pool({ connectionString: databaseUrl(), max: 1 })
  try {
    const result = await pool.query(sql, [...params])
    return result.rows as T[]
  } finally {
    await pool.end()
  }
}
