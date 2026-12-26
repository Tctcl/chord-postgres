---
title: chord-postgres
description: Ein PostgreSQL-Backend für chords Store, damit chord-Apps und pi-durable auf Postgres laufen.
---

chord-postgres gibt chords Store ein PostgreSQL-Backend. chord betreibt seinen Store auf jeder `SqliteDatabase` – fünf
asynchrone SQL-Methoden plus `transaction` und `close`, und genauso hängt sein Cloudflare-Durable-Object-Backend daran –
und dieses Paket liefert diese Schnittstelle über [node-postgres](https://node-postgres.com), in einer in sich
geschlossenen SQL-Dialektschicht.

Darauf bekommen chord-Apps ihre deklarierten Tabellen, die Dokumenten-Engine, die Outbox und `export`/`import` auf
Postgres, und pi-durable bekommt einen `Storage` mit einem einzigen Aufruf (`chord-postgres/pi-durable`), weil
pi-durables eigenes `StoreStorage` ein `Storage` über einem chord-Store ist – an pi-durable ändert sich nichts.

## Warum diese Form

chords Store spricht SQLites Dialekt über eine kleine Executor-Schnittstelle; die Naht zwischen chord und diesem Paket
ist also SQL. Das macht die Übersetzung explizit und testbar: `src/dialect.ts` übersetzt genau die Statements, die chord
1.12.0 erzeugt, jedes Konstrukt steht in der Referenz, und was die Schicht nicht kennt, wirft, statt an Postgres
weitergereicht zu werden. Ein falsch übersetztes Statement schreibt die falsche Zeile; ein abgelehntes lässt einen Test
fehlschlagen.

Der Vertrag ist außerdem eine Queue: chord verlangt von einem Adapter, dass er unabhängige Operationen und andere
Transaktionen serialisiert, bis eine Transaktion abgeschlossen ist, weil der Store rohe Reads herausgibt und sein
`lastSeq` im Speicher erst nach `COMMIT` weiterzählt. SQLite serialisiert alles auf einer Verbindung; dieser Adapter
macht es mit einer Queue, und jede Transaktion nimmt zusätzlich einen Advisory Lock auf das Schema, weil ein
Postgres-`BEGIN` keine Schreibsperre mitbringt, so wie `BEGIN IMMEDIATE` sie nimmt.

## Installation

```bash
pnpm add chord-postgres @earendil-works/chord @earendil-works/pi-durable
# npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

pi-durable ist optional: der Root-Einstiegspunkt braucht nur chord, und nur der Subpath `chord-postgres/pi-durable`
importiert pi-durable.

## pi-durable in einem Aufruf

```ts
import { postgresStorage } from 'chord-postgres/pi-durable'
import { Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
```

Das ist das ganze Setup. `storage.close(context)` (was `harness.close(context)` aufruft) schließt den Store und mit ihm
den Pool.

## chord

```ts
import { postgresBackend, openPostgresStore } from 'chord-postgres'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openStore, defineTable, int, str } from '@earendil-works/chord'

// the common case: a store, closed once, owning its pool
const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)

// or wire chord yourself
const store2 = await openStore(await postgresBackend({ connection: process.env.DATABASE_URL }), context)
```

`openStore` und `importStore` schließen das Backend, das sie bekommen; ein so geöffneter Store besitzt also seinen Pool:
`store.close` ist alles, was zu tun bleibt. `postgresDatabase(options)` ist die dritte Tür, für einen Host, der die rohe
`SqliteDatabase` will.

## Kompatibilität

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| 0.6.x | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |

Jeder Pull Request fährt die Test-Suites gegen Postgres 16, 17, 18 und 19; die komplette Pipeline, inklusive des
Paket-Smoke-Tests, läuft auf 19.

## Was es nicht macht

- Die Dialektschicht ist gegen den SQL-Code von chord 1.12.0 geprüft, nicht gegen beliebiges SQLite. Ein chord-Release,
  das ein neues Konstrukt erzeugt, lässt dieses Paket werfen, bis das Konstrukt übersetzt ist.
- Ein Store pro Schema. Mehrere Stores auf einem Schema beschädigen die Zeilen des jeweils anderen nicht, aber ihre
  Metadaten-Zeile gilt nach dem Prinzip „wer zuletzt schreibt, gewinnt“; öffne stattdessen mehrere Storages auf einem
  Store.
- Die Server-Encoding der Datenbank muss UTF-8 sein, weil chords Textvergleich die Code-Point-Reihenfolge ist und
  `COLLATE "C"` genau die reproduziert.
- Eine verlorene Verbindung ist für dieses Datenbankobjekt endgültig. Es rastet ein, und du öffnest ein neues.

Die vollständige Liste steht unter [Grenzen](./docs/limitations/).

## Doku

- [Erste Schritte](./docs/getting-started/) – Installation, pi-durable, chord, Schließen
- [API](./docs/api/) – jeder Export, beide Einstiegspunkte
- [Optionen](./docs/options/) – Verbindung, Pool, Schema, Timeouts, owner
- [Wie es funktioniert](./docs/how-it-works/) – die Queue, die Schreibsperre, der Latch, der Schutz gegen eine zu neue
  Schema-Version
- [Die SQL-Dialektschicht](./docs/dialect/) – jedes übersetzte und jedes abgelehnte Konstrukt
- [Kompatibilität und Pflege](./docs/compatibility-and-maintenance/) – was festgelegt ist und warum
- [Grenzen](./docs/limitations/) – was es noch nicht macht
