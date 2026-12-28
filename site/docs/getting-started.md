---
title: Getting started
description: Install chord-postgres, open a pi-durable Storage or a chord store on Postgres, and close it again.
sidebar:
  order: 1
---

chord-postgres has two doors. `chord-postgres/pi-durable` opens a pi-durable `Storage`; `chord-postgres` opens a chord
store (`postgresDatabase`, `postgresBackend`, `openPostgresStore`). Both take a `postgres://` connection string, or a
node-postgres `Pool` you already have.

## Install

```bash
pnpm add chord-postgres @earendil-works/chord @earendil-works/pi-durable
# npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

`@earendil-works/chord` is a required peer. `@earendil-works/pi-durable` is an optional peer: the root entry does not
import it, and only the `chord-postgres/pi-durable` subpath does. `pg` is a normal dependency of this package.

The adapter creates its schema (`chord` by default) when it is missing, so the database user needs the right to create
it. Nothing outside that schema is touched.

## pi-durable

```ts
import { postgresStorage } from 'chord-postgres/pi-durable'
import { Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
```

That is the whole pi-durable setup. What `postgresStorage` does:

1. opens the chord store on Postgres (`openPostgresStore` with the same options, minus `owner`);
2. claims the owner's tables in that store with pi-durable's own `StoreStorage.open(store, owner, context)`;
3. returns a `Storage` that also exposes `store`, and whose `close` closes the store as well.

The `owner` is the name pi-durable's tables live under, as `"<owner>:<table>"`. pi-durable's rule for it is
`[a-z0-9@/._~-]+`, and Postgres' 63-byte identifier limit caps it at 38 characters, because the longest name
pi-durable declares is `<owner>:entries:conversation`.

## chord

`postgresDatabase` returns a chord `SqliteDatabase`; `postgresBackend` wraps it for `openStore`/`importStore`; and
`openPostgresStore` does both and calls `openStore`:

```ts
import { postgresBackend, openPostgresStore } from 'chord-postgres'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openStore, defineTable, int, str } from '@earendil-works/chord'

// the common case: a store, closed once, owning its connection
const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)

// or wire chord yourself
const store2 = await openStore(await postgresBackend({ connection: process.env.DATABASE_URL }), context)
```

`openStore` and `importStore` close the backend they are given, so a store opened this way owns its connection: `store.close`
is all there is to do.

`postgresDatabase` is the raw form, for a host that wants the `SqliteDatabase` itself — for a custom backend, or for a
store it opens with its own call:

```ts
import { postgresDatabase } from 'chord-postgres'

const database = await postgresDatabase({ connection: process.env.DATABASE_URL, schema: 'app_store' })
// … chord work …
await database.close()
```

## Closing

Closing is the caller's job. It frees the schema for the next process, and an open store keeps the Node process alive.

| You opened | Close |
| --- | --- |
| `postgresDatabase` | `database.close()` — ends the connection, leaves a pool it came from open |
| `postgresBackend` / `openPostgresStore` | the store's `close` — `openStore` closes the backend, which ends the connection |
| `postgresStorage` | `storage.close(context)` — releases the owner's claims, then closes the store and the connection |

`harness.close(context)` calls the storage's `close`, so a pi-durable host does not close anything twice. When a call
that opens throws, the adapter closes what it already opened before rethrowing.

## Next

- [API](../api/) — every export and what it is for
- [Options](../options/) — what the entry points take
- [How it works](../how-it-works/) — the owner lock, the queue, the latch
