/**
 * Fail closed: a lost connection is permanent for the database object that lost it.
 *
 * A commit whose connection died may or may not have committed, and the store's in-memory id allocator only learns the
 * new `next_id` from the reply that never arrived. Reconnecting transparently — the tempting default, and what a `pg`
 * pool does on its own — could therefore hand out an id a lost transaction already used. So the adapter latches, and
 * every later call rejects with `ConnectionLostError` until the object is closed. `close` still works, which is how a
 * host recovers: build a new database object.
 *
 * The kill is real: `pg_terminate_backend` on the adapter's own backend, the way the report's reference test does it.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { defineTable, int, StoreOwnerTables, str } from '@earendil-works/chord'
import { afterAll, describe, expect, it } from 'vitest'

import { ConnectionLostError, postgresDatabase } from '../src/index.js'
import { databaseUrl, dropSchema, rawQuery, uniqueSchema } from './helpers.js'

const schemas: string[] = []

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
})

/** Waits for the server's kill to reach the client's socket and for `pg` to notice. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 250))
}

/** Walks an error's `cause` chain: chord wraps a backend failure in its own `storage_failed` error. */
function causedByConnectionLoss(error: unknown): boolean {
  for (let at: unknown = error; at !== undefined && at !== null; at = (at as { cause?: unknown }).cause) {
    if (at instanceof ConnectionLostError) return true
  }
  return false
}

/** Terminates the adapter's own backend, and nothing else. */
async function killBackend(pid: number): Promise<void> {
  const rows = await rawQuery<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated', [pid])
  expect(rows[0]?.terminated).toBe(true)
}

describe('a lost connection', () => {
  it('latches a permanent failure and refuses to reconnect', async () => {
    const schema = uniqueSchema('fail')
    schemas.push(schema)
    const database = await postgresDatabase({ connection: databaseUrl(), schema }, context)
    try {
      const pid = (await database.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))?.pid
      expect(pid).toBeGreaterThan(0)
      expect(await database.all('SELECT 1 AS one')).toEqual([{ one: 1 }])

      await killBackend(pid as number)
      await settle()

      // Every later call rejects with this adapter's own error, whether or not the socket has been declared dead yet:
      // a statement that reaches the dead socket fails and latches, and one that starts afterwards is refused.
      await expect(database.all('SELECT 1 AS one')).rejects.toBeInstanceOf(ConnectionLostError)
      await expect(database.get('SELECT 1 AS one')).rejects.toBeInstanceOf(ConnectionLostError)
      await expect(database.run('SELECT 1')).rejects.toBeInstanceOf(ConnectionLostError)
      await expect(database.transaction(async () => undefined)).rejects.toBeInstanceOf(ConnectionLostError)
    } finally {
      // Closing is the one thing that must still work, or a host could never let go of the pool.
      await expect(database.close()).resolves.toBeUndefined()
      // And it is idempotent.
      await expect(database.close()).resolves.toBeUndefined()
    }
  })

  it('fails the store’s commit, and the store with it', async () => {
    const schema = uniqueSchema('failstore')
    schemas.push(schema)
    const database = await postgresDatabase({ connection: databaseUrl(), schema }, context)
    const { openStore, sqliteBackend } = await import('@earendil-works/chord')
    const store = await openStore(sqliteBackend(database), context)
    try {
      const pid = (await store.read(async (executor) => {
        const row = await executor.get<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        return row?.pid
      }, context)) as number
      await killBackend(pid)
      await settle()

      const Table = defineTable('t', { version: 1, columns: { id: int(), name: str() }, key: ['id'] })
      const tables = new StoreOwnerTables(store, 'app', { label: 'fail-closed' })
      const table = tables.declare(Table)
      // The store is mid-`prepare` of a table it just declared: the DDL fails with the latched error, and chord wraps it
      // in `storage_failed` because a backend failure is an unknown outcome for the store.
      const failure = await tables.prepare(context).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeDefined()
      expect(causedByConnectionLoss(failure)).toBe(true)
      // From here the store is stopped: fail closed all the way up, not just at the driver.
      await expect(store.read(async () => undefined, context)).rejects.toThrow(/storage failed/u)
      void table
    } finally {
      await store.close(context).catch(() => undefined)
    }
  })
})
