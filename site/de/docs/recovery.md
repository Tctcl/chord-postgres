---
title: Nach einer verlorenen Verbindung
description: Warum eine verlorene Verbindung für einen Store endgültig ist, und der Code, der Storage und Harness neu öffnet.
sidebar:
  order: 4
---

Ein Neustart der Datenbank, ein Failover oder ein Netzwerkfehler beendet die Verbindung des Stores. Der Store verbindet
sich nicht von selbst neu: Ein Commit, der gerade lief, kann gespeichert sein oder auch nicht, und erst ein neues Öffnen
liest die Antwort aus der Datenbank. Die Begründung steht unter [Fail closed](../how-it-works/#fail-closed).

Wiederherstellen heißt also: schließen, was übrig ist, und Storage und Harness neu öffnen. Nichts, was committet war,
geht verloren, und `resume()` setzt unterbrochene Arbeit fort.

## Das Rezept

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

`harnessOptions` ist das, was du `Harness.open` ohnehin übergibst: `registry`, `models` und deine Einstellungen.

## Benutzen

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

- **Nimm immer den aktuellen `harness`.** Konversationen, Submissions und Watches von einem alten sind mit ihm
  gestorben; hol sie dir über ihre ID neu.
- **Eine Anfrage, die während des Verlusts gescheitert ist,** hat einen unbekannten Ausgang. Schick sie mit derselben
  `requestId` noch einmal, dann gibt pi-durable die schon gespeicherte Submission zurück statt einer zweiten.
- **`waitForOwnerMs`** deckt den Moment ab, in dem der Server den Lock der gestorbenen Verbindung noch hält.

Das Repository führt dieses Rezept gegen ein echtes `pg_terminate_backend` aus, in
[`test/recovery.test.ts`](https://github.com/Tctcl/chord-postgres/blob/main/test/recovery.test.ts).

## Ohne pi-durable

Ein chord-Store funktioniert genauso: Übergib `onConnectionLost` an `openPostgresStore`, schließe den Store mit `close`
und öffne ihn neu.
