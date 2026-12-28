/**
 * One owner per schema.
 *
 * chord's store keeps its last seq and its id allocator in memory, so two stores on one schema would hand out the same
 * ids however well their transactions are serialised. The adapter refuses the second one with a session-level advisory
 * lock on the connection it also writes with: whoever loses the lock has lost the connection.
 *
 * A second *reader* is a documented pi-durable setup (`Harness.open` with `readOnly: true`), so it has a door of its own.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { StagedWrite } from '@earendil-works/chord'
import { defineTable, int, StoreOwnerTables, str } from '@earendil-works/chord'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { Client, Pool } from 'pg'
import { afterAll, describe, expect, it } from 'vitest'

import { ConnectionLostError, openPostgresStore, postgresDatabase, StoreInUseError } from '../src/index.js'
import type { PostgresStoreOptions } from '../src/index.js'
import { postgresStorage } from '../src/pi-durable.js'
import { databaseUrl, dropSchema, noModels, rawQuery, uniqueSchema } from './helpers.js'

const schemas: string[] = []

/** A schema dropped when the file is done. */
function newSchema(): string {
  const schema = uniqueSchema('own')
  schemas.push(schema)
  return schema
}

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
})

const Entry = defineTable('entry', { version: 1, columns: { id: int(), name: str() }, key: ['id'] })
const fence = { admit: () => true, adopt: () => undefined }

/** A store with one declared table, and a commit of one row to it. */
async function openEntries(schema: string, options: Partial<PostgresStoreOptions> = {}) {
  const store = await openPostgresStore({ connection: databaseUrl(), schema, ...options }, context)
  const tables = new StoreOwnerTables(store, 'app', { label: 'ownership' })
  const table = tables.declare(Entry)
  await tables.prepare(context)
  const put = async (id: number): Promise<void> => {
    const encoded = table.encode({ id, name: `name-${String(id)}` })
    const write: StagedWrite = { order: 'write', apply: async (step) => [await table.put(step, encoded)] }
    await store.commit([write], fence, context)
  }
  const ids = async (): Promise<number[]> =>
    await store.read(async (executor) => {
      const rows = await executor.all<{ id: number }>('SELECT "id" FROM "app:entry" ORDER BY "id"')
      return rows.map((row) => row.id)
    }, context)
  return { store, put, ids }
}

describe('a schema with an owner', () => {
  it('refuses a second store at once and leaves the first one working', async () => {
    const schema = newSchema()
    const owner = await openEntries(schema)
    try {
      const refused = await openPostgresStore({ connection: databaseUrl(), schema }, context).catch(
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(StoreInUseError)
      expect((refused as StoreInUseError).schema).toBe(schema)
      await owner.put(1)
      expect(await owner.ids()).toEqual([1])
    } finally {
      await owner.store.close(context)
    }
  })

  it('lets one of two racing opens of a new schema win', async () => {
    const schema = newSchema()
    const results = await Promise.allSettled([
      postgresDatabase({ connection: databaseUrl(), schema }),
      postgresDatabase({ connection: databaseUrl(), schema }),
    ])
    const won = results.filter((result) => result.status === 'fulfilled')
    const lost = results.filter((result) => result.status === 'rejected')
    await Promise.all(won.map(async (result) => await result.value.close()))
    expect(won).toHaveLength(1)
    expect(lost[0]?.reason).toBeInstanceOf(StoreInUseError)
  })

  it('does not stand in the way of another schema', async () => {
    const first = await postgresDatabase({ connection: databaseUrl(), schema: newSchema() })
    const second = await postgresDatabase({ connection: databaseUrl(), schema: newSchema() })
    await Promise.all([first.close(), second.close()])
  })

  it('is free the moment its owner has closed', async () => {
    const schema = newSchema()
    for (let round = 0; round < 10; round += 1) {
      const database = await postgresDatabase({ connection: databaseUrl(), schema })
      await database.close()
    }
  })

  it('is handed to a store that waited for it', async () => {
    const schema = newSchema()
    const owner = await openEntries(schema)
    await owner.put(1)
    const waiting = openEntries(schema, { waitForOwnerMs: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 400))
    await owner.store.close(context)
    const next = await waiting
    try {
      await next.put(2)
      expect(await next.ids()).toEqual([1, 2])
    } finally {
      await next.store.close(context)
    }
  })

  it('refuses a store that waited in vain', async () => {
    const schema = newSchema()
    const owner = await postgresDatabase({ connection: databaseUrl(), schema })
    try {
      const started = Date.now()
      await expect(
        postgresDatabase({ connection: databaseUrl(), schema, waitForOwnerMs: 600 }),
      ).rejects.toBeInstanceOf(StoreInUseError)
      expect(Date.now() - started).toBeGreaterThanOrEqual(590)
    } finally {
      await owner.close()
    }
  })

  it('goes to the next store when its owner loses the connection, and the old one can no longer write', async () => {
    const schema = newSchema()
    const old = await postgresDatabase({ connection: databaseUrl(), schema })
    await old.run('CREATE TABLE kept ("id" bigint PRIMARY KEY)')
    const pid = (await old.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))?.pid
    await rawQuery('SELECT pg_terminate_backend($1)', [pid])

    const next = await postgresDatabase({ connection: databaseUrl(), schema, waitForOwnerMs: 5_000 })
    try {
      await expect(old.run('INSERT INTO kept ("id") VALUES (?)', 1)).rejects.toBeInstanceOf(ConnectionLostError)
      expect(await next.all('SELECT "id" FROM kept')).toEqual([])
    } finally {
      await old.close()
      await next.close()
    }
  })

  it('stays usable when a transaction could not begin', async () => {
    const schema = newSchema()
    const database = await postgresDatabase({ connection: databaseUrl(), schema, statementTimeoutMs: 300 })
    // The lock a chord-postgres before the owner lock takes for each of its transactions.
    const older = new Client({ connectionString: databaseUrl() })
    await older.connect()
    try {
      await older.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`chord-postgres:${schema}`])
      await expect(database.transaction(async () => undefined)).rejects.toThrow(/statement timeout/u)
      expect(await database.all('SELECT 1 AS "one"')).toEqual([{ one: 1 }])
    } finally {
      await older.end()
      await database.close()
    }
  })
})

describe('a pool the host shares with the adapter', () => {
  it('gives one connection and gets no session settings back', async () => {
    const pool = new Pool({ connectionString: databaseUrl(), max: 2 })
    try {
      const before = await pool.query('SHOW search_path')
      const database = await postgresDatabase({ pool, schema: newSchema() })
      await database.run('CREATE TABLE things ("id" bigint PRIMARY KEY)')
      expect(pool.totalCount - pool.idleCount).toBe(1)
      // The host's own queries go on beside it, outside the adapter's schema.
      expect((await pool.query('SHOW search_path')).rows).toEqual(before.rows)
      await database.close()
      const after = await Promise.all([pool.query('SHOW search_path'), pool.query('SHOW search_path')])
      expect(after.map((result) => result.rows)).toEqual([before.rows, before.rows])
    } finally {
      await pool.end()
    }
  })
})

describe('a read-only store', () => {
  it('sees what the owner commits and cannot write', async () => {
    const schema = newSchema()
    const owner = await openEntries(schema)
    await owner.put(1)
    const viewer = await openEntries(schema, { readOnly: true })
    try {
      expect(await viewer.ids()).toEqual([1])
      await owner.put(2)
      expect(await viewer.ids()).toEqual([1, 2])
      await expect(viewer.put(3)).rejects.toThrow()
      expect(await owner.ids()).toEqual([1, 2])
    } finally {
      await viewer.store.close(context)
      await owner.store.close(context)
    }
  })

  it('reads one state in a transaction and never waits for the owner', async () => {
    const schema = newSchema()
    const owner = await postgresDatabase({ connection: databaseUrl(), schema })
    await owner.run('CREATE TABLE kept ("id" bigint PRIMARY KEY)')
    const viewer = await postgresDatabase({ connection: databaseUrl(), schema, readOnly: true })
    try {
      await owner.transaction(async (transaction) => {
        await transaction.run('INSERT INTO kept ("id") VALUES (?)', 1)
        // The owner holds the writer lock here; a viewer that asked for it would wait for this very callback.
        expect(await viewer.transaction(async (reader) => await reader.all('SELECT "id" FROM kept'))).toEqual([])
      })
      await viewer.transaction(async (reader) => {
        expect(await reader.all('SELECT "id" FROM kept')).toEqual([{ id: 1 }])
        await owner.run('INSERT INTO kept ("id") VALUES (?)', 2)
        expect(await reader.all('SELECT "id" FROM kept')).toEqual([{ id: 1 }])
      })
      await expect(viewer.run('INSERT INTO kept ("id") VALUES (?)', 3)).rejects.toThrow(/read-only transaction/u)
    } finally {
      await viewer.close()
      await owner.close()
    }
  })

  it('refuses a schema without a store, and does not create it', async () => {
    const schema = newSchema()
    await expect(postgresDatabase({ connection: databaseUrl(), schema, readOnly: true })).rejects.toThrow(
      /holds no store/u,
    )
    expect(await rawQuery('SELECT to_regnamespace($1) IS NULL AS missing', [schema])).toEqual([{ missing: true }])
  })

  it('carries a read-only Harness beside the one that owns the session', async () => {
    const schema = newSchema()
    const connection = databaseUrl()
    const harnessOptions = { registry: createRegistry(), models: noModels }
    const storage = await postgresStorage({ connection, schema, owner: 'app' }, context)
    const owner = await Harness.open(storage, harnessOptions, context)
    try {
      const root = await owner.root(context)
      const viewing = await postgresStorage({ connection, schema, owner: 'app', readOnly: true }, context)
      const viewer = await Harness.open(viewing, { ...harnessOptions, readOnly: true }, context)
      try {
        expect((await viewer.root(context)).id).toBe(root.id)
        const added = await owner.createConversation({ ownership: { kind: 'ownerless' } }, context)
        expect((await viewer.conversation(added.id, context))?.id).toBe(added.id)
      } finally {
        await viewer.close(context)
      }
      expect((await owner.root(context)).id).toBe(root.id)
    } finally {
      await owner.close(context)
    }
  })
})
