---
title: chord-postgres
description: Postgres storage for pi-durable and chord. Keep your agents' conversations, tasks and state in your own database.
---

chord-postgres keeps the conversations, tasks and state of your pi-durable agents in Postgres, the database you already
run, back up and monitor. You do not have to write a storage adapter. chord apps without pi-durable get the same.

## Install

```bash
npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

## Use it with pi-durable

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { Harness } from '@earendil-works/pi-durable'
import { postgresStorage } from 'chord-postgres/pi-durable'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
harness.resume()
```

That is the whole setup. The tables are created on the first start, and `harness.close(context)` closes the connection
too. The [example](https://github.com/Tctcl/chord-postgres/tree/main/examples/pi-durable) runs with Docker and needs no
API key.

## Use it with chord

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openPostgresStore } from 'chord-postgres'

const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)
```

pi-durable is optional here: only `chord-postgres/pi-durable` imports it.

## Before you use it in production

- **One process writes to a store at a time.** A second one gets `StoreInUseError`; it can look on with `readOnly`.
- **Deploys stop the old process first.** The new one waits for it with `waitForOwnerMs`.
- **A lost connection is final for that store.** Close it and open it again, as in the
  [recovery recipe](./docs/recovery/).
- **Connect directly or through a session pooler**, not through PgBouncer in transaction mode.

The full list is on [Limitations](./docs/limitations/).

## Compatibility

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| 0.6.x and later | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |

Every pull request runs the suites against Postgres 16, 17, 18 and 19; the full pipeline, including the package smoke
test, runs on 19.

## Docs

- [Getting started](./docs/getting-started/) — install, pi-durable, chord, closing
- [API](./docs/api/) — every export, both entry points
- [Options](./docs/options/) — connection, pool, schema, timeouts, owner
- [Recovering from a lost connection](./docs/recovery/) — opening storage and Harness again
- [One store or many?](./docs/one-store-or-many/) — several agents in one store, or a schema per tenant
- [How it works](./docs/how-it-works/) — the owner lock, the queue, the latch, the schema version guard
- [The SQL dialect layer](./docs/dialect/) — every construct translated, and every one refused
- [Compatibility and maintenance](./docs/compatibility-and-maintenance/) — what is pinned and why
- [Limitations](./docs/limitations/) — what it does not do yet
