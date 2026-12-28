---
title: Recovering from a lost connection
description: Why a lost connection is final for one store, and the code that opens storage and Harness again.
sidebar:
  order: 4
---

A database restart, a failover or a network fault ends the store's connection. The store does not reconnect by itself:
a commit that was under way may or may not have been stored, and only opening the store again reads the answer from the
database. See [Fail closed](../how-it-works/#fail-closed) for the reasoning.

So recovery means: close what is left, then open storage and Harness again. Nothing that was committed is lost, and
`resume()` continues work that was interrupted.

## The recipe

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { Harness } from '@earendil-works/pi-durable'
import { postgresStorage } from 'chord-postgres/pi-durable'
import type { PostgresStorageOptions } from 'chord-postgres/pi-durable'

async function openHarness(storageOptions: PostgresStorageOptions): Promise<Harness> {
  let onLost = (): void => undefined
  const storage = await postgresStorage({ ...storageOptions, onConnectionLost: () => onLost() }, context)
  const harness = await Harness.open(storage, harnessOptions, context)
  // Without this an idle Harness would find out with its next request.
  onLost = () => void harness.close(context).catch(() => undefined)
  return harness
}

export function supervise(storageOptions: PostgresStorageOptions, onOpen: (harness: Harness) => void) {
  let current: Harness | undefined
  let stopping = false
  const run = async (): Promise<void> => {
    let delay = 250
    while (!stopping) {
      try {
        current = await openHarness(storageOptions)
      } catch (error) {
        console.error('could not open the harness, trying again', error)
        await new Promise((resolve) => setTimeout(resolve, delay))
        delay = Math.min(delay * 2, 10_000)
        continue
      }
      delay = 250
      // `stop` may have come while this was opening.
      if (stopping) void current.close(context).catch(() => undefined)
      else onOpen(current)
      // Settles once the Harness has let go of its storage, whether it failed or was closed.
      await current.closed
    }
  }
  const running = run()
  return {
    stop: async (): Promise<void> => {
      stopping = true
      await current?.close(context).catch(() => undefined)
      await running
    },
  }
}
```

`harnessOptions` is what you pass to `Harness.open` anyway: `registry`, `models` and your settings.

## Using it

```ts
let harness: Harness | undefined

const supervisor = supervise(
  { connection: process.env.DATABASE_URL, owner: 'my-app', waitForOwnerMs: 10_000 },
  (opened) => {
    harness = opened
    harness.resume()
  },
)

process.once('SIGTERM', () => void supervisor.stop())
```

- **Always use the current `harness`.** Conversations, submissions and watches you got from an old one are dead with it;
  get them again by id.
- **A request that failed during the loss** has an unknown outcome. Send it again with the same `requestId`, and
  pi-durable returns the submission it already stored instead of a second one.
- **`waitForOwnerMs`** covers the moment in which the server still holds the lock of the connection that died.

The repository runs this recipe against a real `pg_terminate_backend`, in
[`test/recovery.test.ts`](https://github.com/Tctcl/chord-postgres/blob/main/test/recovery.test.ts).

## Without pi-durable

A chord store works the same way: pass `onConnectionLost` to `openPostgresStore`, `close` the store, and open it again.
