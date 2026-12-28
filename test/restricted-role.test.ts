/**
 * A role that may only work inside a schema an admin created.
 *
 * Postgres checks CREATE on the database before it looks whether a schema exists, so `CREATE SCHEMA IF NOT EXISTS`
 * refused a role that already had a schema it owned or could use. These cases use real roles and real grants.
 */
import { randomBytes } from 'node:crypto'

import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { StagedWrite } from '@earendil-works/chord'
import { defineTable, int, StoreOwnerTables, str } from '@earendil-works/chord'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import type { ConversationId } from '@earendil-works/pi-durable'
import { afterAll, describe, expect, it } from 'vitest'

import { openPostgresStore } from '../src/index.js'
import { postgresStorage } from '../src/pi-durable.js'
import { databaseUrl, dropSchema, noModels, rawQuery, uniqueSchema } from './helpers.js'

const schemas: string[] = []
const roles: string[] = []

afterAll(async () => {
  await Promise.all(schemas.map(async (schema) => dropSchema(schema)))
  for (const role of roles) await rawQuery(`DROP ROLE IF EXISTS "${role}"`)
})

function newSchema(): string {
  const schema = uniqueSchema('role')
  schemas.push(schema)
  return schema
}

/** A real login role with no right to create schemas in the database. */
async function newRole(): Promise<{ role: string; password: string }> {
  const role = `r_${randomBytes(6).toString('hex')}`
  const password = randomBytes(16).toString('hex')
  await rawQuery(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
  roles.push(role)
  return { role, password }
}

function roleUrl(role: string, password: string): string {
  const url = new URL(databaseUrl())
  url.username = role
  url.password = password
  return url.href
}

const Entry = defineTable('entry', { version: 1, columns: { id: int(), name: str() }, key: ['id'] })
const fence = { admit: () => true, adopt: () => undefined }

async function openEntries(connection: string, schema: string) {
  const store = await openPostgresStore({ connection, schema }, context)
  const tables = new StoreOwnerTables(store, 'app', { label: 'restricted-role' })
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

describe('a restricted role', () => {
  it('opens and commits in a schema the role owns', async () => {
    const { role, password } = await newRole()
    const schema = newSchema()
    await rawQuery(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`)

    const opened = await openEntries(roleUrl(role, password), schema)
    try {
      await opened.put(1)
      expect(await opened.ids()).toEqual([1])
    } finally {
      await opened.store.close(context)
    }
  })

  it('opens and commits in an admin-owned schema with USAGE and CREATE granted', async () => {
    const { role, password } = await newRole()
    const schema = newSchema()
    await rawQuery(`CREATE SCHEMA "${schema}"`)
    await rawQuery(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`)

    const opened = await openEntries(roleUrl(role, password), schema)
    try {
      await opened.put(1)
      expect(await opened.ids()).toEqual([1])
    } finally {
      await opened.store.close(context)
    }
  })

  it('opens a second time after closing, when the adapter table and view already exist', async () => {
    const { role, password } = await newRole()
    const schema = newSchema()
    await rawQuery(`CREATE SCHEMA "${schema}"`)
    await rawQuery(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`)
    const connection = roleUrl(role, password)

    const first = await openEntries(connection, schema)
    try {
      await first.put(1)
    } finally {
      await first.store.close(context)
    }
    const objects = await rawQuery<{ name: string; kind: string }>(
      `SELECT c.relname::text AS name, c.relkind::text AS kind
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname IN ('chord_postgres_adapter', 'sqlite_master')
        ORDER BY c.relname`,
      [schema],
    )
    expect(objects).toEqual([
      { name: 'chord_postgres_adapter', kind: 'r' },
      { name: 'sqlite_master', kind: 'v' },
    ])

    const second = await openEntries(connection, schema)
    try {
      await second.put(2)
      expect(await second.ids()).toEqual([1, 2])
    } finally {
      await second.store.close(context)
    }
  })

  it('rejects a missing schema when the role may not create one, with a clear error and the Postgres error as cause', async () => {
    const { role, password } = await newRole()
    const schema = newSchema()
    const failure = await openPostgresStore({ connection: roleUrl(role, password), schema }, context).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    const message = failure instanceof Error ? failure.message : ''
    expect(message).toContain(`the schema "${schema}" does not exist`)
    expect(message).toMatch(/create it and grant USAGE and CREATE on it to the role/u)
    expect(message).toContain(`CREATE SCHEMA "${schema}"`)
    expect(message).toContain(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`)
    const cause = failure instanceof Error ? failure.cause : undefined
    expect(cause).toBeInstanceOf(Error)
    expect(cause instanceof Error && 'code' in cause ? cause.code : undefined).toBe('42501')
    expect(
      await rawQuery(
        'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS present',
        [schema],
      ),
    ).toEqual([{ present: false }])
  })

  it('creates an upper-case schema when only its lower-case counterpart exists', async () => {
    const lower = newSchema()
    const upper = lower.toUpperCase()
    schemas.push(upper)
    await rawQuery(`CREATE SCHEMA "${lower}"`)

    const opened = await openEntries(databaseUrl(), upper)
    try {
      await opened.put(1)
      expect(await opened.ids()).toEqual([1])
    } finally {
      await opened.store.close(context)
    }
  })

  it('opens an existing upper-case schema for a restricted role instead of calling it missing', async () => {
    const { role, password } = await newRole()
    const lower = newSchema()
    const upper = lower.toUpperCase()
    schemas.push(upper)
    await rawQuery(`CREATE SCHEMA "${upper}"`)
    await rawQuery(`GRANT USAGE, CREATE ON SCHEMA "${upper}" TO "${role}"`)

    const opened = await openEntries(roleUrl(role, password), upper)
    try {
      await opened.put(1)
      expect(await opened.ids()).toEqual([1])
    } finally {
      await opened.store.close(context)
    }
  })

  it('refuses another role until an admin changes the owner of the tables and view', async () => {
    const schema = newSchema()
    await rawQuery(`CREATE SCHEMA "${schema}"`)
    const admin = await openPostgresStore({ connection: databaseUrl(), schema }, context)
    await admin.close(context)

    const { role, password } = await newRole()
    await rawQuery(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`)
    const failure = await openPostgresStore({ connection: roleUrl(role, password), schema }, context).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect(failure instanceof Error && 'code' in failure ? failure.code : undefined).toBe('42501')
  })

  it('opens pi-durable storage and commits in an admin-owned schema', async () => {
    const { role, password } = await newRole()
    const schema = newSchema()
    await rawQuery(`CREATE SCHEMA "${schema}"`)
    await rawQuery(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`)
    const connection = roleUrl(role, password)
    const harnessOptions = { registry: createRegistry(), models: noModels }

    const storage = await postgresStorage({ connection, schema, owner: 'app' }, context)
    const harness = await Harness.open(storage, harnessOptions, context)
    let id: ConversationId
    try {
      const created = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context)
      id = created.id
    } finally {
      await harness.close(context)
    }

    const again = await postgresStorage({ connection, schema, owner: 'app' }, context)
    const reopened = await Harness.open(again, harnessOptions, context)
    try {
      expect((await reopened.conversation(id, context))?.id).toBe(id)
    } finally {
      await reopened.close(context)
    }
  })
})
