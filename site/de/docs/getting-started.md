---
title: Erste Schritte
description: chord-postgres installieren, einen pi-durable-Storage oder einen chord-Store auf Postgres öffnen und wieder schließen.
sidebar:
  order: 1
---

chord-postgres hat zwei Türen. `chord-postgres/pi-durable` öffnet einen pi-durable-`Storage`; `chord-postgres` öffnet
einen chord-Store (`postgresDatabase`, `postgresBackend`, `openPostgresStore`). Beide nehmen einen
`postgres://`-Verbindungsstring oder einen node-postgres-`Pool`, den du schon hast.

## Installation

```bash
pnpm add chord-postgres @earendil-works/chord @earendil-works/pi-durable
# npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

`@earendil-works/chord` ist ein erforderlicher Peer. `@earendil-works/pi-durable` ist ein optionaler Peer: der
Root-Einstiegspunkt importiert ihn nicht, nur der Subpath `chord-postgres/pi-durable` tut das. `pg` ist eine normale
Abhängigkeit dieses Pakets.

Der Adapter legt sein Schema an (`chord` als Vorgabe), wenn es fehlt; der Datenbankbenutzer braucht also das Recht, es
zu erzeugen. Außerhalb dieses Schemas wird nichts angefasst.

## pi-durable

```ts
import { postgresStorage } from 'chord-postgres/pi-durable'
import { Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
```

Das ist das ganze pi-durable-Setup. Was `postgresStorage` macht:

1. den chord-Store auf Postgres öffnen (`openPostgresStore` mit denselben Optionen, ohne `owner`);
2. die Tabellen des Owners in diesem Store mit pi-durables eigenem `StoreStorage.open(store, owner, context)` belegen;
3. einen `Storage` zurückgeben, der zusätzlich `store` anbietet und dessen `close` auch den Store schließt.

Der `owner` ist der Name, unter dem die Tabellen von pi-durable liegen, als `"<owner>:<table>"`. pi-durables Regel
dafür ist `[a-z0-9@/._~-]+`, und Postgres' Grenze von 63 Byte pro Identifier deckelt ihn bei 38 Zeichen, weil der längste
Name, den pi-durable deklariert, `<owner>:entries:conversation` ist.

## chord

`postgresDatabase` gibt eine chord-`SqliteDatabase` zurück; `postgresBackend` verpackt sie für `openStore`/`importStore`;
und `openPostgresStore` macht beides und ruft `openStore` auf:

```ts
import { postgresBackend, openPostgresStore } from 'chord-postgres'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openStore, defineTable, int, str } from '@earendil-works/chord'

// the common case: a store, closed once, owning its connection
const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)

// or wire chord yourself
const store2 = await openStore(await postgresBackend({ connection: process.env.DATABASE_URL }), context)
```

`openStore` und `importStore` schließen das Backend, das sie bekommen; ein so geöffneter Store besitzt also seine Verbindung:
`store.close` ist alles, was zu tun bleibt.

`postgresDatabase` ist die rohe Form, für einen Host, der die `SqliteDatabase` selbst will – für ein eigenes Backend
oder für einen Store, den er mit einem eigenen Aufruf öffnet:

```ts
import { postgresDatabase } from 'chord-postgres'

const database = await postgresDatabase({ connection: process.env.DATABASE_URL, schema: 'app_store' })
// … chord work …
await database.close()
```

## Schließen

Schließen ist Sache des Aufrufers. Es gibt das Schema für den nächsten Prozess frei, und ein offener Store hält den
Node-Prozess am Leben.

| Geöffnet hast du | Schließen mit |
| --- | --- |
| `postgresDatabase` | `database.close()` – beendet die Verbindung und lässt einen Pool, aus dem sie kam, offen |
| `postgresBackend` / `openPostgresStore` | dem `close` des Stores – `openStore` schließt das Backend, und das beendet die Verbindung |
| `postgresStorage` | `storage.close(context)` – gibt die Belegungen des Owners frei und schließt dann Store und Verbindung |

`harness.close(context)` ruft das `close` des Storages auf, ein pi-durable-Host schließt also nichts doppelt. Wenn ein
Aufruf, der öffnet, wirft, schließt der Adapter das, was er bereits geöffnet hat, bevor er den Fehler weiterreicht.

## Weiter

- [API](../api/) – jeder Export und wofür er da ist
- [Optionen](../options/) – was die Einstiegspunkte nehmen
- [Wie es funktioniert](../how-it-works/) – der Besitzer-Lock, die Queue, der Latch
