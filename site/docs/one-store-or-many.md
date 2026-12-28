---
title: One store or many?
description: When several agents should share one Postgres store and when each user or tenant should get a schema of its own.
sidebar:
  order: 5
---

Use one store by default. Use one schema per tenant when tenants must be backed up or deleted alone, when different
processes serve them, or when one tenant must not wait in another's queue. The cost is one connection per open store.

| | One store, many agents | One schema per user or tenant |
| --- | --- | --- |
| Connections | One per open store | One per open tenant |
| Commits | One shared queue | One queue per tenant |
| Isolation | Shared store | Independent stores |
| Backup and deletion | Whole store | One tenant |
| Who owns it | One process; each agent its own `owner` | One process per tenant |
| Second opener | `StoreInUseError` | `StoreInUseError` |

## What limits you

One open store uses one Postgres connection for as long as it is open. Postgres allows 100 connections by default
(`max_connections`), a few of them reserved for superusers, shared with everything else on the server. A store runs one
statement at a time; all its agents share that queue. A small commit took about 7 ms on a developer machine with
Postgres in Docker, roughly 130 per second; a remote database is slower because each commit needs several round trips.

With one schema per tenant, each open tenant store has its own connection and queue, so tenants do not wait in each
other's queue. They still share the server. Different processes can own different tenants. One tenant can be backed up or deleted alone
(`pg_dump --schema`, `DROP SCHEMA ... CASCADE` while the store is closed). A process that opens a tenant's store another
process has open gets `StoreInUseError`.

## Several agents in one store

Open the store once, then open a storage for each owner on it:

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { Harness } from '@earendil-works/pi-durable'
import { StoreStorage } from '@earendil-works/pi-durable/storage/store'
import { openPostgresStore } from 'chord-postgres'

const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)
const alice = await Harness.open(await StoreStorage.open(store, 'alice', context), harnessOptions, context)
const bob = await Harness.open(await StoreStorage.open(store, 'bob', context), harnessOptions, context)

await alice.close(context)
await bob.close(context)
await store.close(context)
```

`harnessOptions` is what you pass to `Harness.open` anyway: `registry`, `models` and your settings. Closing a harness
closes its storage but leaves the store open, so close the store too.

## One schema per tenant

Pass a different `schema` for each tenant. `schema` accepts only a plain identifier of up to 63 characters
(`[A-Za-z_][A-Za-z0-9_$]*`), so an id with hyphens such as a UUID is refused; replace the hyphens with underscores
before using it as a schema name. Close a tenant's store when it is not in use to free its connection:

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { postgresStorage } from 'chord-postgres/pi-durable'

const schemaFor = (tenant: string): string => `tenant_${tenant.replaceAll('-', '_')}`

const storageFor = async (tenant: string) =>
  await postgresStorage(
    { connection: process.env.DATABASE_URL, schema: schemaFor(tenant), owner: 'app' },
    context,
  )

const acme = await storageFor('acme')
const globex = await storageFor('globex')

await acme.close(context)
await globex.close(context)
```
