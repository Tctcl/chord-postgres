/**
 * Ownership over a network that misbehaves: a host that vanishes, and a pooler that moves clients between sessions.
 *
 * Needs Docker and more than a minute, because it waits for Postgres' own timeouts. Run it with `pnpm test:docker`.
 */
import { setTimeout as sleep } from 'node:timers/promises'

import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ConnectionLostError, postgresDatabase, StoreInUseError } from '../../src/index.js'
import { uniqueSchema } from '../helpers.js'
import { cleanUp, startHost, startPostgres, startTransactionPooler } from './docker.js'

/** The docs promise about a minute and a half; the rest is room for a slow machine. */
const TAKEOVER_MS = 100_000

let direct: string

beforeAll(async () => {
  direct = await startPostgres()
}, 180_000)

afterAll(cleanUp, 60_000)

async function takeOver(schema: string): Promise<number> {
  // Still locked: Postgres has not been told that the owner is gone.
  await expect(postgresDatabase({ connection: direct, schema })).rejects.toBeInstanceOf(StoreInUseError)
  const started = Date.now()
  const next = await postgresDatabase({ connection: direct, schema, waitForOwnerMs: TAKEOVER_MS })
  await next.close()
  return Date.now() - started
}

describe.concurrent('the owner’s host loses power', () => {
  it('frees the schema when the store was idle', { timeout: 180_000 }, async () => {
    const schema = uniqueSchema()
    const host = await startHost('idle-host')
    await postgresDatabase({ connection: host.url, schema })
    await host.cut()
    console.log(`idle: taken over after ${await takeOver(schema)} ms`)
  })

  it('frees the schema when Postgres was sending it an answer', { timeout: 180_000 }, async () => {
    const schema = uniqueSchema()
    const host = await startHost('busy-host')
    const owner = await postgresDatabase({ connection: host.url, schema })
    // The answer is sent after the cut, so Postgres has data on the wire that nobody acknowledges.
    owner.all("SELECT pg_sleep(4), repeat('x', 100000) AS body").catch(() => undefined)
    await sleep(500)
    await host.cut()
    await sleep(5_000)
    console.log(`sending: taken over after ${await takeOver(schema)} ms`)
  })
})

describe('a pooler in transaction mode', () => {
  it('refuses a second store and stops before writing on another session', { timeout: 120_000 }, async () => {
    const connection = await startTransactionPooler()
    const schema = uniqueSchema()
    const owner = await postgresDatabase({ connection, schema })
    await owner.transaction(async (tx) => tx.run('CREATE TABLE t ("id" bigint)'))
    // Both clients share one server session here, and a session may take its own lock twice.
    await expect(postgresDatabase({ connection, schema })).rejects.toBeInstanceOf(StoreInUseError)

    // An open transaction keeps the session that holds the lock, so the pooler gives the store another one.
    const other = new Client({ connectionString: connection })
    await other.connect()
    try {
      await other.query('BEGIN')
      await other.query('SELECT 1')
      const write = owner.transaction(async (tx) => tx.run('INSERT INTO t ("id") VALUES (1)'))
      await expect(write).rejects.toBeInstanceOf(ConnectionLostError)
    } finally {
      await other.end()
      await owner.close()
    }

    const check = new Client({ connectionString: direct })
    await check.connect()
    try {
      expect((await check.query(`SELECT count(*)::int AS n FROM "${schema}".t`)).rows).toEqual([{ n: 0 }])
    } finally {
      await check.end()
    }
  })
})
