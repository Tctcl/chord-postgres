/**
 * The executor itself: the five methods plus `transaction` and `close`, on the contract's terms.
 *
 * These are the parts of `SqliteDatabase` no chord store path reaches in the other suites: `exec` with several
 * statements, `runCounted`'s count, values the store never binds, a transaction's rollback and handle lifetime, the
 * statement timeout, and what `close` refuses afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ClosedError, postgresDatabase } from '../src/index.js'
import type { PostgresDatabase } from '../src/index.js'
import { databaseUrl, dropSchema, rawQuery, uniqueSchema } from './helpers.js'

const schemas: string[] = []

/** A database on its own schema, dropped when the file is done. */
async function open(options: { statementTimeoutMs?: number } = {}): Promise<PostgresDatabase> {
  const schema = uniqueSchema('exec')
  schemas.push(schema)
  return await postgresDatabase({ connection: databaseUrl(), schema, ...options })
}

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
})

describe('executor', () => {
  let database: PostgresDatabase

  beforeAll(async () => {
    database = await open()
  })

  afterAll(async () => {
    await database.close().catch(() => undefined)
  })

  it('runs several statements in one exec', async () => {
    // chord's contract: "`exec` runs SQL text without bindings and may contain several statements".
    await database.exec(`
      CREATE TABLE things ("id" bigint PRIMARY KEY, "name" text COLLATE "C" NOT NULL);
      INSERT INTO things ("id", "name") VALUES (1, 'one'), (2, 'two');
    `)
    const rows = await database.all<{ id: number; name: string }>('SELECT "id", "name" FROM things ORDER BY "id"')
    expect(rows).toEqual([
      { id: 1, name: 'one' },
      { id: 2, name: 'two' },
    ])
  })

  it('counts what a runCounted statement changed', async () => {
    expect(await database.runCounted('UPDATE things SET "name" = ? WHERE "id" = ?', 'uno', 1)).toBe(1)
    expect(await database.runCounted('UPDATE things SET "name" = ? WHERE "id" > ?', 'x', 100)).toBe(0)
    expect(await database.runCounted('DELETE FROM things WHERE "id" >= ?', 1)).toBe(2)
    expect(await database.runCounted('DELETE FROM things WHERE "id" >= ?', 1)).toBe(0)
  })

  it('binds the values the store never does', async () => {
    await database.run('CREATE TABLE kinds ("b" bytea NOT NULL, "n" bigint NOT NULL, "s" text)')
    const bytes = new Uint8Array([0, 1, 254, 255])
    await database.run('INSERT INTO kinds ("b", "n", "s") VALUES (?, ?, ?)', bytes, 42n, null)
    const row = await database.get<{ b: Uint8Array; n: number; s: string | null }>('SELECT "b", "n", "s" FROM kinds')
    // `pg` returns `bytea` as a `Buffer`, which is a `Uint8Array`: the contract's value type, not a copy.
    expect(row?.b).toBeInstanceOf(Uint8Array)
    expect([...(row?.b ?? [])]).toEqual([0, 1, 254, 255])
    // `bigint` comes back as a number: the adapter's type parser. A value JavaScript cannot hold exactly throws
    // instead of losing digits.
    expect(row?.n).toBe(42)
    expect(row?.s).toBeNull()
    await expect(database.all('SELECT ?::bigint AS "n"', 9007199254740993n)).rejects.toThrow(/larger than JavaScript/u)
  })

  it('answers undefined and [] for no rows', async () => {
    expect(await database.get('SELECT 1 AS "one" FROM kinds WHERE false')).toBeUndefined()
    expect(await database.all('SELECT 1 AS "one" FROM kinds WHERE false')).toEqual([])
  })

  it('commits a transaction and rolls one back with the same error', async () => {
    await database.run('CREATE TABLE txns ("id" bigint PRIMARY KEY)')

    const failure = new Error('deliberate refusal')
    await expect(
      database.transaction(async (transaction) => {
        await transaction.run('INSERT INTO txns ("id") VALUES (?)', 1)
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(await database.all('SELECT "id" FROM txns')).toEqual([])

    const stored = await database.transaction(async (transaction) => {
      await transaction.run('INSERT INTO txns ("id") VALUES (?)', 2)
      const row = await transaction.get<{ id: number }>('SELECT "id" FROM txns WHERE "id" = ?', 2)
      await transaction.exec('INSERT INTO txns ("id") VALUES (3)')
      return row?.id
    })
    // The transaction sees its own writes, and they are there afterwards.
    expect(stored).toBe(2)
    expect(await database.all('SELECT "id" FROM txns ORDER BY "id"')).toEqual([{ id: 2 }, { id: 3 }])
  })

  it('invalidates a transaction handle once the callback settles', async () => {
    let escaped: { run(sql: string): Promise<void> } | undefined
    await database.transaction(async (transaction) => {
      escaped = transaction
    })
    await expect(escaped?.run('INSERT INTO txns ("id") VALUES (9)')).rejects.toBeInstanceOf(ClosedError)
  })

  it('refuses a statement on the database from inside its own transaction', async () => {
    // The contract describes a call like this as waiting for the transaction and never settling — a deadlock. Failing
    // loudly is this adapter's deliberate deviation.
    await expect(
      database.transaction(async () => {
        await database.all('SELECT 1 AS "one"')
      }),
    ).rejects.toThrow(/inside its own transaction/u)
  })

  it('lets a statement from another async context wait for the transaction', async () => {
    // The regression a live pi-durable session hit: a turn's commit holds the transaction while another request (a
    // transcript read, a poll) issues its own statement on the same database. That caller is not inside the transaction
    // and never deadlocks — the contract's rule is that it waits — so it must not be refused.
    let release = (): void => undefined
    let entered = (): void => undefined
    const opened = new Promise<void>((resolve) => {
      entered = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const committing = database.transaction(async (transaction) => {
      await transaction.run('INSERT INTO txns ("id") VALUES (?)', 4)
      entered()
      await held
      await transaction.run('INSERT INTO txns ("id") VALUES (?)', 5)
    })
    await opened

    const concurrent = database.get<{ one: number }>('SELECT 1 AS "one"')
    await Promise.resolve()
    release()

    await expect(committing).resolves.toBeUndefined()
    // Queued behind the commit, not rejected: it answers once the transaction has finished.
    await expect(concurrent).resolves.toEqual({ one: 1 })
  })

  it('rejects a transaction Postgres rolled back at COMMIT', async () => {
    // Postgres answers COMMIT with a successful ROLLBACK when a statement in the transaction had failed. A callback that
    // swallowed that failure must not be told its writes are stored.
    const swallowed = database.transaction(async (transaction) => {
      await transaction.run('INSERT INTO txns ("id") VALUES (?)', 50)
      await transaction.run('INSERT INTO txns ("id") VALUES (?)', 50).catch(() => undefined)
    })
    await expect(swallowed).rejects.toThrow(/rolled the transaction back/u)
    expect(await database.all('SELECT "id" FROM txns WHERE "id" = ?', 50)).toEqual([])
  })

  it('rejects everything after close, and nothing on a second close', async () => {
    const closed = await open()
    await closed.close()
    await expect(closed.close()).resolves.toBeUndefined()
    await expect(closed.all('SELECT 1 AS "one"')).rejects.toBeInstanceOf(ClosedError)
    await expect(closed.transaction(async () => undefined)).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('the statement timeout', () => {
  it('cancels a slow statement without latching the connection', async () => {
    const database = await open({ statementTimeoutMs: 100 })
    try {
      // A cancelled statement is a query error, not a lost connection: the object must stay usable.
      await expect(database.all('SELECT pg_sleep(2) AS "s"')).rejects.toThrow(/statement timeout|canceling statement/u)
      const answer = await database.get<{ one: number }>('SELECT 1 AS "one"')
      expect(answer?.one).toBe(1)
    } finally {
      await database.close()
    }
  })

  it('is off when the option is zero, so a slow statement is allowed to finish', async () => {
    const database = await open({ statementTimeoutMs: 0 })
    try {
      const setting = await database.get<{ setting: string }>(
        `SELECT setting FROM pg_settings WHERE name = 'statement_timeout'`,
      )
      expect(setting?.setting).toBe('0')
    } finally {
      await database.close()
    }
  })
})

describe('the server encoding', () => {
  it('refuses a database that is not UTF-8 and leaves nothing in it', async () => {
    const name = uniqueSchema('latin')
    await rawQuery(`CREATE DATABASE "${name}" ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`)
    const url = new URL(databaseUrl())
    url.pathname = `/${name}`
    try {
      await expect(postgresDatabase({ connection: url.href })).rejects.toThrow(/encoding is LATIN1, not UTF8/u)
    } finally {
      await rawQuery(`DROP DATABASE "${name}" WITH (FORCE)`)
    }
  })
})
