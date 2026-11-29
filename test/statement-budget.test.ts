/**
 * The statement budget: what a commit costs on the wire.
 *
 * chord's store is built to make a commit cheap — one backend transaction, one `UPDATE chord_meta` and (with an outbox
 * one) `INSERT chord_outbox` per *commit*, however many writes it holds — and this adapter must not spend that away. The
 * numbers below are the adapter's whole overhead, so a future change that starts asking the catalogue per statement, or
 * wrapping every statement in a savepoint, fails here instead of quietly tripling a remote commit's latency.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { StagedWrite } from '@earendil-works/chord'
import { bool, defineTable, int, json, num, str, StoreOwnerTables, unknown } from '@earendil-works/chord'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { openPostgresStore } from '../src/index.js'
import { databaseUrl, dropSchema, uniqueSchema } from './helpers.js'

/** Every statement `pg` sends, counted at the driver: the adapter's own `pg` client is the only source. */
const counter = { statements: 0 }
const prototype = Client.prototype as unknown as { query: (...args: unknown[]) => unknown }
const original = prototype.query

beforeAll(() => {
  prototype.query = function (this: unknown, ...args: unknown[]) {
    counter.statements += 1
    return original.apply(this, args)
  }
})

afterAll(() => {
  prototype.query = original
})

const Item = defineTable('item', {
  version: 1,
  columns: { id: int(), name: str(), ratio: num(), alive: bool(), body: json(unknown(), { version: 1 }) },
  key: ['id'],
})

const fence = { admit: () => true, adopt: () => undefined }
const claimant = { label: 'statement-budget' }

let schema: string
let store: Awaited<ReturnType<typeof openPostgresStore>>
let item: Awaited<ReturnType<StoreOwnerTables['declare']>>

/** Counts the statements one commit costs. */
async function cost(writes: readonly StagedWrite[]): Promise<number> {
  const before = counter.statements
  await store.commit(writes, fence, context)
  return counter.statements - before
}

/** A whole-row put of row `id`. */
function put(id: number): StagedWrite {
  const encoded = item.encode({ id, name: `name-${String(id)}`, ratio: id / 4, alive: true, body: { id } })
  return { order: 'write', apply: async (step) => [await item.put(step, encoded)] }
}

describe('statements per commit', () => {
  beforeAll(async () => {
    schema = uniqueSchema('budget')
    store = await openPostgresStore({ connection: databaseUrl(), schema }, context)
    const tables = new StoreOwnerTables(store, 'app', claimant)
    item = tables.declare(Item)
    // The table's DDL and the first catalogue read are setup, not commit cost.
    await tables.prepare(context)
    await store.commit([put(1)], fence, context)
  })

  afterAll(async () => {
    await store.close(context).catch(() => undefined)
    await dropSchema(schema)
  })

  it('costs one transaction, one per row and one for the metadata', async () => {
    // `BEGIN` + the writer's advisory lock are one round trip, then each `put` is one `INSERT … ON CONFLICT`, then
    // chord's `UPDATE chord_meta SET last_seq, next_id` and the `COMMIT`.
    expect(await cost([put(2)])).toBe(4)
  })

  it('adds exactly one statement per row, whatever the batch holds', async () => {
    expect(await cost([put(3), put(4), put(5), put(6), put(7)])).toBe(8)
    // Same again, warm: no catalogue read, no re-rendered SQL, nothing that a repeat pays for.
    expect(await cost([put(8), put(9), put(10), put(11), put(12)])).toBe(8)
  })

  it('reads inside a transaction without a second transaction or a savepoint', async () => {
    const before = counter.statements
    const rows = await store.readTransaction(async (executor) => {
      const found = await executor.get<{ found: number }>('SELECT 1 AS found FROM "app:item" WHERE "id" = ?', 3)
      const all = await executor.all<{ id: number }>('SELECT "id" FROM "app:item" ORDER BY "id" LIMIT ?', 2)
      return { found, all }
    }, context)
    // `BEGIN` + the advisory lock, two reads, `COMMIT`.
    expect(counter.statements - before).toBe(4)
    expect(rows.found?.found).toBe(1)
    expect(rows.all.map((row) => row.id)).toEqual([1, 2])
  })
})
