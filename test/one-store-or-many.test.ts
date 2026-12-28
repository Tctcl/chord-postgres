/**
 * The two code samples of `site/docs/one-store-or-many.md`, run against Postgres.
 *
 * Several agents share one store through separate `StoreStorage` owners, or each tenant gets a schema of its own.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { StoreStorage } from '@earendil-works/pi-durable/storage/store'
import { afterAll, describe, expect, it } from 'vitest'

import { openPostgresStore } from '../src/index.js'
import { postgresStorage } from '../src/pi-durable.js'
import { databaseUrl, dropSchema, noModels, rawQuery, uniqueSchema } from './helpers.js'

const schemas: string[] = []

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
})

describe('one store or many', () => {
  it('opens several agents on one store, each with its own owner', async () => {
    const schema = uniqueSchema('many')
    schemas.push(schema)
    const harnessOptions = { registry: createRegistry(), models: noModels }

    const store = await openPostgresStore({ connection: databaseUrl(), schema }, context)
    try {
      const alice = await Harness.open(await StoreStorage.open(store, 'alice', context), harnessOptions, context)
      const bob = await Harness.open(await StoreStorage.open(store, 'bob', context), harnessOptions, context)
      let aliceOpen = true
      try {
        const fromAlice = await alice.createConversation({ ownership: { kind: 'ownerless' } }, context)
        expect((await alice.conversation(fromAlice.id, context))?.id).toBe(fromAlice.id)
        await alice.close(context)
        aliceOpen = false
        // Closing alice's Harness closed its storage, not the store bob still runs on.
        const fromBob = await bob.createConversation({ ownership: { kind: 'ownerless' } }, context)
        expect((await bob.conversation(fromBob.id, context))?.id).toBe(fromBob.id)
      } finally {
        if (aliceOpen) await alice.close(context)
        await bob.close(context)
      }
    } finally {
      await store.close(context)
    }
  })

  it('gives each tenant its own schema', async () => {
    const schemaFor = (tenant: string): string => `tenant_${tenant.replaceAll('-', '_')}`
    const storageFor = async (tenant: string) => {
      const schema = schemaFor(tenant)
      schemas.push(schema)
      return await postgresStorage({ connection: databaseUrl(), schema, owner: 'app' }, context)
    }

    const acmeTenant = uniqueSchema('acme').replace('_', '-')
    const globexTenant = uniqueSchema('globex').replace('_', '-')
    const acme = await storageFor(acmeTenant)
    const globex = await storageFor(globexTenant)
    try {
      const rows = await rawQuery<{ nspname: string }>(
        `SELECT nspname::text AS nspname FROM pg_catalog.pg_namespace
          WHERE nspname = ANY($1) ORDER BY nspname`,
        [[schemaFor(acmeTenant), schemaFor(globexTenant)]],
      )
      expect(new Set(rows.map((row) => row.nspname))).toEqual(
        new Set([schemaFor(acmeTenant), schemaFor(globexTenant)]),
      )
    } finally {
      await acme.close(context)
      await globex.close(context)
    }
  })
})
