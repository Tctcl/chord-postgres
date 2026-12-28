/**
 * chord's store surface on Postgres.
 *
 * This is the layer a chord app reads and writes through, exercised at the seam a backend sees: declared tables holding
 * every column type, `evolveTable`'s DDL and data steps, the query vocabulary (`prefix`, `inArray`, comparisons,
 * ordering by code point), the expression writers (`add`, `max`, `coalesce`, `replacePrefix`, `concat`), the documents
 * engine, `export`/`importStore`, the outbox and `onCommitted`.
 *
 * Writes are staged as an adapter stages them: `OwnerTable.encode` + `put` inside a `StagedWrite` handed to
 * `store.commit`. pi-durable's `StoreStorage` does the same, so the conformance suite beside this file covers the read
 * planner's `exists`/join shapes through its own queries.
 */
import {
  and,
  bool,
  defineTable,
  eq,
  evolveTable,
  gt,
  importStore,
  inArray,
  insertDocument,
  int,
  json,
  loadDocument,
  listDocuments,
  ne,
  num,
  opt,
  or,
  prefix,
  query,
  readDocument,
  retireRecord,
  sqliteBackend,
  str,
  StoreOwnerTables,
  unknown,
  writeContent,
} from '@earendil-works/chord'
import type { Columns, DecodedRow, OwnerTable, Query, StagedWrite, TableDefinition } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openPostgresStore, postgresDatabase } from '../src/index.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { databaseUrl, dropSchema, rawQuery, uniqueSchema } from './helpers.js'

/** Every column kind the store declares, plus an `opt(...)` column and a defaulted one. */
const Item = defineTable('item', {
  version: 1,
  columns: {
    id: int(),
    name: str(),
    ratio: num(),
    alive: bool(),
    rank: int({ default: 7 }),
    note: opt(str()),
    body: json(unknown(), { version: 1 }),
  },
  key: ['id'],
  indexes: { by_name: ['name'], by_rank: ['rank'] },
})

/** `Item` at version 2: a new defaulted column, a rename and an index. */
const ItemV2 = evolveTable(Item, (t) =>
  // `note` is `opt(...)`, so it cannot be indexed; the new non-`opt` column can.
  t.add('colour', str({ default: 'unset' })).rename('note', 'remark').index('by_colour', ['colour']),
)

/** A commit fence that admits everything and adopts nothing: the store already did both by the time a test reads. */
const fence = { admit: () => true, adopt: () => undefined }

/** One claimant object for every claim this file makes: chord identifies a claim's owner by identity, not by label. */
const claimant = { label: 'store.test' }

let schema: string
let store: Awaited<ReturnType<typeof openPostgresStore>>
let item: OwnerTable

/** Stages one `put` of `row` into `table`. */
function putRow(table: OwnerTable, row: Record<string, unknown>): StagedWrite {
  const encoded = table.encode(row)
  return { order: 'write', apply: async (step) => [await table.put(step, encoded)] }
}

/** Reads `table` through the store's query vocabulary: the condition and order chord renders its SQL from. */
async function select<C extends Columns, K extends readonly string[]>(
  table: OwnerTable,
  q: Query<C, K>,
  limit = 100,
): Promise<DecodedRow[]> {
  return store.read(async (executor) => await table.select(executor, q.condition, q.order, limit, context), context)
}

/** Declares `definition` under the test owner, as an adapter declares its tables. */
async function declare(opened: Awaited<ReturnType<typeof openPostgresStore>>, definition: TableDefinition) {
  const tables = new StoreOwnerTables(opened, 'app', claimant)
  const table = tables.declare(definition)
  await tables.prepare(context)
  return { tables, table }
}

beforeAll(async () => {
  schema = uniqueSchema('store')
  store = await openPostgresStore({ connection: databaseUrl(), schema }, context)
  item = (await declare(store, Item)).table
})

afterAll(async () => {
  await store.close(context).catch(() => undefined)
  await dropSchema(schema)
})

describe('declared tables', () => {
  it('stores and reads every column type', async () => {
    await store.commit(
      [
        putRow(item, {
          id: 1,
          name: 'a name with an é and a ß',
          ratio: 0.1 + 0.2,
          alive: true,
          note: 'present',
          body: { nested: [1, 'two', true, null] },
        }),
        putRow(item, { id: 2, name: 'plain', ratio: 1e-7, alive: false, body: {} }),
      ],
      fence,
      context,
    )

    const one = await store.read(async (executor) => item.get(executor, [1], context), context)
    expect(one).toEqual({
      id: 1,
      name: 'a name with an é and a ß',
      // `num` columns are `double precision`: the value survives exactly, where Postgres' `REAL` (float4) would not.
      ratio: 0.1 + 0.2,
      alive: true,
      rank: 7,
      note: 'present',
      body: { nested: [1, 'two', true, null] },
    })

    const two = await store.read(async (executor) => item.get(executor, [2], context), context)
    expect(two).toEqual({ id: 2, name: 'plain', ratio: 1e-7, alive: false, rank: 7, body: {} })
    // An `opt(...)` column that was never written is absent, not null: chord reads `NULL` as absence.
    expect(two !== undefined && 'note' in two).toBe(false)
  })

  it('replaces a whole row on a second put', async () => {
    await store.commit([putRow(item, { id: 2, name: 'replaced', ratio: 2.5, alive: true, body: [] })], fence, context)
    const two = await store.read(async (executor) => item.get(executor, [2], context), context)
    expect(two).toMatchObject({ id: 2, name: 'replaced', alive: true, rank: 7 })
  })

  it('orders text by code point, not by a locale collation', async () => {
    // `B` (0x42) sorts before `a` (0x61) only in byte order; a locale collation puts `a` first. Text columns are
    // declared `text COLLATE "C"` for exactly this, because chord's `compareText` and its `prefix` ranges assume it.
    await store.commit(
      ['B', 'a', 'é', 'Z', 'ﬀ'].map((name, index) =>
        putRow(item, { id: 100 + index, name, ratio: index, alive: true, body: name }),
      ),
      fence,
      context,
    )
    const rows = await select(item, query(Item).where((t) => gt(t.id, 99)).orderBy((t) => t.name))
    expect(rows.map((row) => row['name'])).toEqual(['B', 'Z', 'a', 'é', 'ﬀ'])
  })

  it('matches by prefix, in arrays and by comparison', async () => {
    const byPrefix = await select(item, query(Item).where((t) => prefix(t.name, 'a')).orderBy((t) => t.name))
    expect(byPrefix.map((row) => row['name'])).toEqual(['a', 'a name with an é and a ß'])

    const byName = await select(
      item,
      query(Item).where((t) => inArray(t.name, ['a', 'replaced', 'é'])).orderBy((t) => t.name),
    )
    // Code-point order again: `replaced` (0x72) sorts before `é` (0xC3 0xA9).
    expect(byName.map((row) => row['name'])).toEqual(['a', 'replaced', 'é'])

    // An `inArray` over `int` and over `bool` exercises the typed-array rewrite: a `bool` is stored as 0 and 1, so the
    // binding is a JSON array of numbers and the array's type has to come from the column, not from the values.
    const byId = await select(item, query(Item).where((t) => inArray(t.id, [1, 2, 100])))
    expect(byId.length).toBe(3)
    const alive = await select(item, query(Item).where((t) => eq(t.alive, true)))
    expect(alive.length).toBeGreaterThan(0)
    expect(alive.every((row) => row['alive'] === true)).toBe(true)

    // Row 2 was replaced with `alive: true` above, so `false` matches no row and only the prefix branch returns one.
    const either = await select(
      item,
      query(Item).where((t) => or(and(eq(t.alive, false), gt(t.id, 0)), prefix(t.name, 'Z'))),
    )
    expect(either.map((row) => row['name'])).toEqual(['Z'])

    const excluding = await select(item, query(Item).where((t) => ne(t.name, 'plain')))
    expect(excluding.some((row) => row['name'] === 'plain')).toBe(false)
  })

  it('counts and pages', async () => {
    const count = await store.read(async (executor) => {
      const statement = item.sql.count(undefined)
      const row = await executor.get<{ count: number }>(statement.sql)
      return row?.count
    }, context)
    expect(count).toBe(7)

    const first = await select(item, query(Item).orderBy((t) => t.id), 3)
    expect(first.map((row) => row['id'])).toEqual([1, 2, 100])
  })

  it('pages with a row-value comparison', async () => {
    // chord's page-after-a-cursor statement: `WHERE (order…) > (?, ?)`, which Postgres supports and which decides the
    // parameter types from the row on the left.
    const order = query(Item).orderBy((t) => t.id).order
    const page = await store.read(async (executor) => {
      const statement = item.sql.select(undefined, order, [2], 10)
      return await executor.all<{ id: number }>(statement.sql, ...statement.params)
    }, context)
    expect(page.map((row) => row.id)).toEqual([100, 101, 102, 103, 104])
  })

  it('pages within a listed key, as chord 1.8 renders the arms of a page', async () => {
    // chord 1.8.0's `store/read-plan.js` reads a page that continues within the order's listed leading column as arms
    // of one statement: every list parsed once in a `MATERIALIZED` CTE, then the arms under the order and the limit
    // (`LIMIT +?`). Only chord's object layer opens such a read, so the statement is run here through the adapter.
    await store.commit(
      ['B', 'a', 'b', 'c'].map((name, at) =>
        putRow(item, { id: 300 + at, name, ratio: at, alive: true, body: name }),
      ),
      fence,
      context,
    )
    const rows = await store.read(
      async (executor) =>
        await executor.all<{ id: number; name: string }>(
          `WITH l0(value) AS MATERIALIZED (SELECT value FROM json_each(?))
           SELECT * FROM (
             SELECT t."id", t."name" FROM "app:item" AS t
               WHERE t."id" >= ? AND (t."name") > ?
                 AND t."name" IN (SELECT value FROM l0 WHERE value > ?)
             UNION ALL
             SELECT t."id", t."name" FROM "app:item" AS t
               WHERE t."id" >= ? AND t."name" < ?
           ) ORDER BY "name" ASC LIMIT +?`,
          JSON.stringify(['B', 'a', 'b']),
          300,
          'a',
          'a',
          300,
          'B',
          10,
        ),
      context,
    )
    // The narrowing reads text `COLLATE "C"` (the dialect rule), so the arms agree with chord's code-point order: only
    // `b` passes `value > 'a'` among the listed values, and no row is before `B`. The dialect suite asserts the
    // `COLLATE "C"` itself; this case proves the whole statement runs and returns the page chord expects.
    expect(rows.map((row) => row.name)).toEqual(['b'])
  })

  it('reads keys back as one JSON array, as chord 1.8’s cached tables do', async () => {
    // chord 1.8.0's `store/sql.js` (`getManyColumns`): the keys bound as one JSON array of key arrays, each row with
    // its key's 0-based place in it as `"~at"` (`json_each`'s `key`). A key with no row is simply absent.
    const rows = await store.read(
      async (executor) =>
        await executor.all<{ '~at': number; name: string }>(
          `SELECT j.key AS "~at", t."id", t."name" FROM json_each(?) AS j
             JOIN "app:item" AS t ON t."id" = json_extract(j.value, '$[0]')`,
          JSON.stringify([[300], [302], [999]]),
        ),
      context,
    )
    expect(rows.map((row) => [row['~at'], row.name])).toEqual([
      [0, 'B'],
      [1, 'b'],
    ])
  })

  it('updates rows with the expression writers', async () => {
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            // `add`, `coalesce` and `replacePrefix` are rendered by chord's `exprSql`, which this adapter must
            // translate; `replacePrefix` in particular is `substr` + `||` + `CASE`.
            const statement = item.sql.update(
              {
                rank: { add: [{ col: 'rank' }, 5] },
                name: { replacePrefix: [{ col: 'name' }, 'replaced', 'refitted'] },
                note: { coalesce: [{ col: 'note' }, 'filled'] },
              },
              [2],
              new Map(),
            )
            await step.run(statement.sql, ...statement.params)
            return []
          },
        },
      ],
      fence,
      context,
    )
    const two = await store.read(async (executor) => item.get(executor, [2], context), context)
    expect(two).toMatchObject({ name: 'refitted', rank: 12, note: 'filled' })
  })

  it('renders concat and when', async () => {
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const statement = item.sql.update(
              {
                // `||` concatenation, and a `CASE WHEN` over a condition with its own bindings.
                note: { concat: [{ col: 'note' }, '!'] },
                rank: { when: [{ eq: ['alive', true] }, { add: [{ col: 'rank' }, 100] }, { col: 'rank' }] },
              },
              [2],
              new Map(),
            )
            await step.run(statement.sql, ...statement.params)
            return []
          },
        },
      ],
      fence,
      context,
    )
    const two = await store.read(async (executor) => item.get(executor, [2], context), context)
    expect(two).toMatchObject({ note: 'filled!', rank: 112 })
  })

  it('keeps SQLite’s NULL rule for scalar max/min', async () => {
    // SQLite's scalar `max(a, b)` is NULL when either argument is; Postgres' `GREATEST` ignores NULLs and would answer
    // `a`. Row 3 has no `note`, so a `max(note, name)` there must leave it absent rather than become the name.
    await store.commit([putRow(item, { id: 3, name: 'no note', ratio: 3, alive: true, body: {} })], fence, context)
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const statement = item.sql.update({ note: { max: [{ col: 'note' }, { col: 'name' }] } }, [3], new Map())
            await step.run(statement.sql, ...statement.params)
            return []
          },
        },
      ],
      fence,
      context,
    )
    const three = await store.read(async (executor) => item.get(executor, [3], context), context)
    expect(three !== undefined && 'note' in three).toBe(false)
  })

  it('updates and deletes by condition', async () => {
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const { condition: where } = query(Item).where((t) => prefix(t.name, 'ﬀ'))
            if (where === undefined) throw new Error('the query has no condition')
            const statement = item.sql.updateWhere(where, { rank: 99 }, new Map())
            await step.run(statement.sql, ...statement.params)
            return []
          },
        },
      ],
      fence,
      context,
    )
    const updated = await select(item, query(Item).where((t) => eq(t.rank, 99)))
    expect(updated.map((row) => row['name'])).toEqual(['ﬀ'])

    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const { condition: where } = query(Item).where((t) => inArray(t.id, [100, 101]))
            if (where === undefined) throw new Error('the query has no condition')
            const statement = item.sql.deleteWhere(where)
            await step.run(statement.sql, ...statement.params)
            return []
          },
        },
      ],
      fence,
      context,
    )
    expect(await select(item, query(Item).where((t) => inArray(t.id, [100, 101])))).toEqual([])
  })

  it('migrates a table with evolveTable, DDL and data step in one commit', async () => {
    const declared = await declare(store, ItemV2)
    const migrated = declared.table
    item = migrated

    // The rows written at version 1 survive, with the new column's default.
    const row = await store.read(async (executor) => migrated.get(executor, [1], context), context)
    expect(row).toMatchObject({ id: 1, colour: 'unset', remark: 'present' })

    await store.commit(
      [putRow(migrated, { ...row, colour: 'blue' })],
      fence,
      context,
    )
    const reread = await store.read(async (executor) => migrated.get(executor, [1], context), context)
    expect(reread).toMatchObject({ colour: 'blue', remark: 'present' })

    const byRemark = await select(migrated, query(ItemV2).where((t) => eq(t.remark, 'present')))
    expect(byRemark.map((each) => each['id'])).toEqual([1])
  })
})

describe('documents', () => {
  it('inserts, changes, lists and retires one', async () => {
    const address = { owner: 'app', namespace: 'docs', kind: 'note', key: 'first' }
    let created = 0
    await store.commit(
      [
        {
          order: 'create',
          apply: async (step) => {
            const id = store.ids.mint()
            created = id
            await insertDocument(
              step,
              { ...address, id, history: 'none', createdAt: step.seq, revision: 0, version: 1, fingerprint: 'fp-1' },
              JSON.stringify({ title: 'one' }),
            )
            return []
          },
        },
      ],
      fence,
      context,
    )
    expect(created).toBeGreaterThan(0)

    const record = await store.read(async (executor) => readDocument(executor, created), context)
    expect(record?.key).toBe('first')

    const loaded = await store.read(async (executor) => loadDocument(executor, record!, 'current'), context)
    expect(loaded.value).toEqual({ title: 'one' })

    // A second base at the record's revision: the counted conditional `UPDATE` chord's documents engine runs.
    const changed = { title: 'two' }
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await writeContent(
              step,
              created,
              'none',
              record!.revision,
              { kind: 'base', version: 2, fingerprint: 'fp-2', value: changed },
              JSON.stringify(changed),
            )
            return []
          },
        },
      ],
      fence,
      context,
    )
    const after = await store.read(async (executor) => readDocument(executor, created), context)
    const latest = await store.read(async (executor) => loadDocument(executor, after!, 'current'), context)
    expect(latest.value).toEqual(changed)

    const listed = await store.read(
      async (executor) => await listDocuments(executor, { owner: 'app', namespace: 'docs' }, 'current', 0, 100),
      context,
    )
    // Code-point order by key, through a `SELECT … WHERE owner = ? AND namespace = ? ORDER BY … LIMIT ?`.
    expect(listed.map((each) => each.key)).toEqual(['first'])

    // `history: none` (chord's own): retiring drops the row and its revisions with counted DELETEs.
    await store.commit(
      [
        {
          order: 'retire',
          apply: async (step) => {
            const live = await readDocument(step, created)
            if (live !== undefined) await retireRecord(step, live)
            return []
          },
        },
      ],
      fence,
      context,
    )
    expect(await store.read(async (executor) => readDocument(executor, created), context)).toBeUndefined()
  })
})

describe('the outbox and commits', () => {
  it('records commits and trims them', async () => {
    await store.setOutbox(true, context)
    await store.commit([putRow(item, { id: 900, name: 'outboxed', ratio: 0, alive: true, body: {} })], fence, context)

    const outbox = store.outbox
    expect(outbox).toBeDefined()
    const commits = await outbox!.read(outbox!.floor, 10, context)
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.at(-1)?.writes.some((write) => write.kind === 'put')).toBe(true)

    const through = commits.at(-1)!.seq
    await outbox!.trim(through, context)
    expect(store.outbox!.floor).toBe(through)
    await store.setOutbox(false, context)
  })

  it('announces commits to onCommitted after they are durable', async () => {
    const seen: number[] = []
    const remove = store.onCommitted(
      (lastSeq) => seen.push(lastSeq),
      () => undefined,
    )
    const before = store.lastSeq
    await store.commit([putRow(item, { id: 901, name: 'announced', ratio: 0, alive: true, body: {} })], fence, context)
    // The listener runs in a microtask of its own, never inside the commit.
    await new Promise((resolve) => setTimeout(resolve, 5))
    remove()
    expect(seen).toEqual([before + 1])
    expect(store.lastSeq).toBe(before + 1)
  })
})

describe('export and import', () => {
  it('round-trips a store through an archive into a fresh schema', async () => {
    const parts = []
    for await (const part of store.export(context)) parts.push(part)
    // The manifest, every table's record and rows, the documents: one part at least, and a last one with the `end`.
    expect(parts.length).toBeGreaterThan(2)

    const imported = uniqueSchema('import')
    const database = await postgresDatabase({ connection: databaseUrl(), schema: imported })
    try {
      const restored = await importStore(sqliteBackend(database), parts, context)
      expect(restored.lastSeq).toBe(store.lastSeq)

      const tables = new StoreOwnerTables(restored, 'app', claimant)
      const table = tables.declare(ItemV2)
      await tables.prepare(context)
      const row = await restored.read(async (executor) => table.get(executor, [1], context), context)
      expect(row).toMatchObject({ id: 1, name: 'a name with an é and a ß', remark: 'present', colour: 'blue' })
      await restored.close(context)
    } finally {
      await dropSchema(imported)
    }
  })
})

describe('the schema itself', () => {
  it('declares text columns with the C collation and integers as bigint', async () => {
    const columns = await rawQuery<{ table_name: string; column_name: string; data_type: string; collation: string | null }>(
      `SELECT table_name::text AS table_name, column_name::text AS column_name, data_type::text AS data_type,
              collation_name::text AS collation
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position`,
      [schema, 'app:item'],
    )
    const byName = new Map(columns.map((column) => [column.column_name, column]))
    expect(byName.get('name')?.data_type).toBe('text')
    expect(byName.get('name')?.collation).toBe('C')
    expect(byName.get('id')?.data_type).toBe('bigint')
    expect(byName.get('ratio')?.data_type).toBe('double precision')
    // `bool` stays an integer with a CHECK, because chord reads `value === 1`.
    expect(byName.get('alive')?.data_type).toBe('bigint')
  })
})
