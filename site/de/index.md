---
title: chord-postgres
description: Postgres-Storage für pi-durable und chord. Konversationen, Tasks und Zustand deiner Agents liegen in deiner eigenen Datenbank.
---

chord-postgres speichert die Konversationen, Tasks und den Zustand deiner pi-durable-Agents in Postgres, also in der
Datenbank, die du ohnehin betreibst, sicherst und überwachst. Du musst keinen eigenen Storage-Adapter schreiben.
chord-Apps ohne pi-durable bekommen dasselbe.

## Installation

```bash
npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

## Mit pi-durable

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { Harness } from '@earendil-works/pi-durable'
import { postgresStorage } from 'chord-postgres/pi-durable'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
harness.resume()
```

Das ist das ganze Setup. Die Tabellen entstehen beim ersten Start, und `harness.close(context)` schließt auch die
Verbindung. Das [Beispiel](https://github.com/Tctcl/chord-postgres/tree/main/examples/pi-durable) läuft mit Docker und
braucht keinen API-Key.

## Mit chord

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openPostgresStore } from 'chord-postgres'

const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)
```

pi-durable ist hier optional: Nur `chord-postgres/pi-durable` importiert es.

## Bevor du es produktiv einsetzt

- **Ein Prozess schreibt zur selben Zeit in einen Store.** Ein zweiter bekommt `StoreInUseError`; mit `readOnly` kann er
  zuschauen.
- **Deploys stoppen zuerst den alten Prozess.** Der neue wartet mit `waitForOwnerMs` auf ihn.
- **Eine verlorene Verbindung ist für den Store endgültig.** Schließe ihn und öffne ihn neu, wie im
  [Rezept zum Wiederherstellen](./docs/recovery/).
- **Verbinde dich direkt oder über einen Session-Pooler**, nicht über PgBouncer im Transaktionsmodus.

Die vollständige Liste steht unter [Grenzen](./docs/limitations/).

## Kompatibilität

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| ab 0.6.x | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |

Jeder Pull Request fährt die Test-Suites gegen Postgres 16, 17, 18 und 19; die komplette Pipeline, inklusive des
Paket-Smoke-Tests, läuft auf 19.

## Doku

- [Erste Schritte](./docs/getting-started/) – Installation, pi-durable, chord, Schließen
- [API](./docs/api/) – jeder Export, beide Einstiegspunkte
- [Optionen](./docs/options/) – Verbindung, Pool, Schema, Timeouts, owner
- [Nach einer verlorenen Verbindung](./docs/recovery/) – Storage und Harness neu öffnen
- [Ein Store oder viele?](./docs/one-store-or-many/) – mehrere Agents in einem Store oder ein Schema pro Mandant
- [Wie es funktioniert](./docs/how-it-works/) – der Besitzer-Lock, die Queue, der Latch, der Schutz gegen eine zu neue
  Schema-Version
- [Die SQL-Dialektschicht](./docs/dialect/) – jedes übersetzte und jedes abgelehnte Konstrukt
- [Kompatibilität und Pflege](./docs/compatibility-and-maintenance/) – was festgelegt ist und warum
- [Grenzen](./docs/limitations/) – was es noch nicht macht
