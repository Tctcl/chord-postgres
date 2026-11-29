/**
 * pi-durable's own storage conformance suite, run through `postgresStorage`.
 *
 * The suite is the ecosystem's only storage contract test: 33 cases covering commits, refusals, pagination, task
 * leases, document history and cursors. `StoreStorage` passes it on SQLite; this file proves the same `Storage` passes
 * it when the chord store underneath lives in Postgres.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { registerStorageConformance } from '@earendil-works/pi-durable/testing'
import { afterAll, describe, expect, it } from 'vitest'

import { postgresStorage } from '../src/pi-durable.js'
import { databaseUrl, dropSchema, uniqueSchema } from './helpers.js'

const schemas: string[] = []

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
})

describe('pi-durable storage conformance on Postgres', () => {
  registerStorageConformance(
    { describe, it: it as unknown as (name: string, test: () => Promise<void>) => unknown, expect },
    'StoreStorage',
    async (use) => {
      const schema = uniqueSchema('conf')
      schemas.push(schema)
      const storage = await postgresStorage(
        { connection: databaseUrl(), schema, owner: 'suite', statementTimeoutMs: 15_000 },
        BACKGROUND_CONTEXT,
      )
      try {
        await use(storage)
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }
    },
  )
})
