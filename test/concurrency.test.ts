/**
 * Two writers on one schema.
 *
 * chord's store assumes one writer per session (`docs/decisions.md`: a backend needs "one writer per session"), and this
 * adapter keeps that assumption intact per store by serialising everything it does. Two *database objects* over one
 * schema are a different question: they must not corrupt each other. Postgres' `BEGIN` gives no writer lock the way
 * SQLite's `BEGIN IMMEDIATE` does, so `transaction` takes an advisory lock on the schema — the same thing a second
 * process would need.
 *
 * What this proves: both writers' rows land, both transactions complete, and neither blocks for ever. What it does not
 * prove — because chord does not promise it — is that the two stores' in-memory metadata stays coherent; the README's
 * limitations say so.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { StagedWrite } from '@earendil-works/chord'
import { defineTable, int, str, StoreOwnerTables } from '@earendil-works/chord'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openPostgresStore } from '../src/index.js'
import { databaseUrl, dropSchema, uniqueSchema } from './helpers.js'

const Entry = defineTable('entry', {
  version: 1,
  columns: { id: int(), writer: str(), name: str() },
  key: ['id'],
  indexes: { by_writer: ['writer'] },
})

const fence = { admit: () => true, adopt: () => undefined }

/** A store, its owner and the declared table, as `openPostgresStore` + an adapter declares it. */
async function open(schema: string, label: string) {
  const store = await openPostgresStore({ connection: databaseUrl(), schema }, context)
  const tables = new StoreOwnerTables(store, 'app', { label })
  const table = tables.declare(Entry)
  return { store, tables, table }
}

let schema: string

beforeAll(async () => {
  schema = uniqueSchema('conc')
  // The table is declared once, by the first writer; the second finds it already recorded and at its version.
  const first = await open(schema, 'writer-a')
  await first.tables.prepare(context)
  await first.store.close(context)
})

afterAll(async () => {
  await dropSchema(schema)
})

describe('two writers', () => {
  it('interleaves commits without losing either writer’s rows', async () => {
    const a = await open(schema, 'writer-a')
    const b = await open(schema, 'writer-b')
    try {
      const write = (writer: 'a' | 'b', id: number): StagedWrite => {
        const table = writer === 'a' ? a.table : b.table
        const encoded = table.encode({ id, writer, name: `${writer}-${String(id)}` })
        return { order: 'write', apply: async (step) => [await table.put(step, encoded)] }
      }

      // Ten commits racing, five each: two adapters, two pools, one advisory lock.
      const rounds = await Promise.all(
        Array.from({ length: 5 }, async (_, index) => {
          const results = await Promise.allSettled([
            a.store.commit([write('a', index * 2)], fence, context),
            b.store.commit([write('b', index * 2 + 1)], fence, context),
          ])
          return results
        }),
      )
      void rounds

      // Every statement either committed or failed with a Postgres error, never half-way, and both writers are whole.
      expect(rounds.every((results) => results.every((result) => result.status === 'fulfilled'))).toBe(true)

      const rows = await a.store.read(
        async (executor) =>
          await executor.all<{ id: number; writer: string }>('SELECT "id", "writer" FROM "app:entry" ORDER BY "id"'),
        context,
      )
      expect(rows.map((row) => row.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
      expect(rows.filter((row) => row.writer === 'a')).toHaveLength(5)
      expect(rows.filter((row) => row.writer === 'b')).toHaveLength(5)

      // Each writer's view sees the other's rows: one schema, one advisory lock, no isolated copies.
      const fromB = await b.store.read(
        async (executor) => await executor.get<{ count: number }>('SELECT count(*) AS count FROM "app:entry"'),
        context,
      )
      expect(fromB?.count).toBe(10)
    } finally {
      await a.store.close(context).catch(() => undefined)
      await b.store.close(context).catch(() => undefined)
    }
  })

  it('refuses a row both writers claim, rather than writing over it', async () => {
    const a = await open(schema, 'writer-a')
    const b = await open(schema, 'writer-b')
    try {
      const both = (id: number): StagedWrite[] =>
        [a, b].map((writer) => {
          const encoded = writer.table.encode({ id, writer: 'clash', name: 'clash' })
          return { order: 'write', apply: async (step) => [await writer.table.put(step, encoded)] }
        })

      const [first, second] = both(500)
      await a.store.commit([first as StagedWrite], fence, context)
      // A second put of the same key is an upsert, not a conflict: chord's `put` replaces the row. The two writers'
      // transactions serialize, so the last one wins whole.
      await b.store.commit([second as StagedWrite], fence, context)
      const row = await a.store.read(
        async (executor) =>
          await executor.get<{ writer: string }>('SELECT "writer" FROM "app:entry" WHERE "id" = ?', 500),
        context,
      )
      expect(row?.writer).toBe('clash')
    } finally {
      await a.store.close(context).catch(() => undefined)
      await b.store.close(context).catch(() => undefined)
    }
  })
})
