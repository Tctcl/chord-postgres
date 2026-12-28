---
title: Ein Store oder viele?
description: Wann mehrere Agents einen Postgres-Store teilen und wann jeder Nutzer oder Mandant ein eigenes Schema bekommt.
sidebar:
  order: 5
---

Nutze standardmäßig einen Store. Nutze ein eigenes Schema pro Mandant, wenn Mandanten allein gesichert oder gelöscht
werden müssen, wenn verschiedene Prozesse sie bedienen oder wenn ein Mandant nicht in der Queue eines anderen
warten darf. Der Preis ist eine Verbindung pro offenem Store.

| | Ein Store, viele Agents | Ein Schema pro Nutzer oder Mandant |
| --- | --- | --- |
| Verbindungen | Eine pro offenem Store | Eine pro offenem Mandanten |
| Commits | Eine gemeinsame Queue | Eine Queue pro Mandant |
| Isolation | Gemeinsamer Store | Unabhängige Stores |
| Sicherung und Löschen | Ganzer Store | Ein Mandant allein |
| Besitz | Ein Prozess; jeder Agent hat seinen eigenen `owner` | Ein Prozess pro Mandant |
| Zweiter Öffner | `StoreInUseError` | `StoreInUseError` |

## Was dich begrenzt

Ein offener Store nutzt eine Postgres-Verbindung, solange er offen ist. Postgres erlaubt standardmäßig 100 Verbindungen
(`max_connections`); ein paar davon sind für Superuser reserviert, und diese 100 Verbindungen werden mit allem anderen
auf dem Server geteilt. Ein Store führt ein Statement nach dem anderen aus; alle seine Agents teilen sich diese Queue.
Ein kleiner Commit dauerte auf einem Entwicklerrechner mit Postgres in Docker etwa 7 ms, also ungefähr 130 pro Sekunde;
eine entfernte Datenbank ist langsamer, weil jeder Commit mehrere Round Trips braucht.

Mit einem Schema pro Mandant hat jeder offene Mandanten-Store seine eigene Verbindung und Queue, Mandanten warten
also nicht aufeinander. Den Server teilen sie sich trotzdem. Verschiedene Prozesse können verschiedene Mandanten besitzen. Einen Mandanten
kannst du allein sichern oder löschen (`pg_dump --schema`, `DROP SCHEMA ... CASCADE`, während der Store geschlossen
ist). Öffnet ein Prozess den Store eines Mandanten, den ein anderer Prozess offen hat, bekommt er `StoreInUseError`.

## Mehrere Agents in einem Store

Öffne den Store einmal und dann für jeden Owner einen Storage darauf:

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

`harnessOptions` ist das, was du `Harness.open` ohnehin übergibst: `registry`, `models` und deine Einstellungen. Wenn
du einen Harness schließt, wird sein Storage geschlossen, der Store bleibt aber offen. Schließe den Store deshalb
auch.

## Ein Schema pro Mandant

Übergib pro Mandant ein anderes `schema`. `schema` akzeptiert nur einen einfachen Identifier mit bis zu 63 Zeichen
(`[A-Za-z_][A-Za-z0-9_$]*`), eine ID mit Bindestrichen wie eine UUID wird also abgelehnt; ersetze die Bindestriche
durch Unterstriche. Schließe den Store eines Mandanten, wenn du ihn nicht nutzt, dann wird seine Verbindung frei:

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
