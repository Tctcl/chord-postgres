---
title: API
description: Jeder Export von chord-postgres und chord-postgres/pi-durable, mit Typ und Zweck.
sidebar:
  order: 2
---

Jeder Export beider Einstiegspunkte, so wie `src/` sie deklariert. Funktionen nehmen einfache Options-Objekte; Typen,
die als „Interface“ gekennzeichnet sind, sind strukturell, ein Wert mit der passenden Form wird also akzeptiert.

## `chord-postgres`

| Export | Art | Was es ist |
| --- | --- | --- |
| `postgresDatabase(options)` | Funktion | Öffnet das Schema und gibt eine `PostgresDatabase` zurück: chords `SqliteDatabase` über einer node-postgres-Verbindung. |
| `postgresBackend(options)` | Funktion | `sqliteBackend(await postgresDatabase(options))` – was `openStore`/`importStore` nehmen. |
| `openPostgresStore(options, context)` | Funktion | Veröffentlicht einen chord-Store auf Postgres: die Datenbank, das Backend, `openStore`. Löst mit chords `ChordStore` auf. |
| `PostgresDatabase` | Klasse | Die Klasse hinter `postgresDatabase`. `schema` ist das Postgres-Schema; `close()` beendet die Verbindung und gibt das Schema frei (ein Pool, aus dem sie kam, bleibt offen). |
| `PostgresDatabaseOptions` | Interface | Was `postgresDatabase` nimmt; siehe [Optionen](../options/). |
| `PostgresStoreOptions` | Interface | Die Optionen des Stores: die der Datenbank plus `outbox`. |
| `PostgresStore` | Typ | `Awaited<ReturnType<typeof openStore>>`, folgt also chord, statt eine Form festzuschreiben. |
| `DEFAULT_SCHEMA` | Konstante | `"chord"`. |
| `DEFAULT_STATEMENT_TIMEOUT_MS` | Konstante | `30000`. |
| `DEFAULT_CONNECTION_TIMEOUT_MS` | Konstante | `10000`. |
| `StoreInUseError` | Klasse | Ein anderer Store hat das Schema zum Schreiben offen. `schema` sagt, welches. |
| `ConnectionLostError` | Klasse | Die Verbindung ist gestorben; dieses Datenbankobjekt ist endgültig unbrauchbar. Trägt den Fehler des Treibers als `cause`. |
| `ClosedError` | Klasse | Die Datenbank oder ein Transaktions-Handle war schon geschlossen, oder es wurde ein Statement auf der Datenbank innerhalb ihrer eigenen Transaktion abgesetzt. |
| `SchemaTooNewError` | Klasse | Das Schema enthält eine neuere Version der eigenen Objekte dieses Adapters. `found` und `supported` sagen, welche. |
| `UnsupportedSqlError` | Klasse | Die Dialektschicht hat ein Statement abgelehnt. `sql` ist das Statement, und die Meldung trägt es ebenfalls. |
| `CONSTRUCTS` | Konstante | Die Tabelle der übersetzten Konstrukte als Daten – dieselbe Liste wie [Die SQL-Dialektschicht](../dialect/). |
| `ColumnKind`, `TableInfo` | Typen | Was der Katalog über eine Tabelle meldet: die Spaltenarten, über die der Übersetzer nachdenkt. |
| `isConnectionLoss(error)` | Funktion | Ob ein Fehler die Verbindung ist und nicht das Statement – das Prädikat hinter dem Latch. |

## `chord-postgres/pi-durable`

| Export | Art | Was es ist |
| --- | --- | --- |
| `postgresStorage(options, context)` | Funktion | Öffnet den Store, belegt die Tabellen des Owners darin und gibt einen pi-durable-`Storage` über `StoreStorage` zurück. |
| `PostgresStorage` | Interface | Dieser `Storage` plus sein `store` (der chord-Store) – und sein `close` schließt den Store mit. |
| `PostgresStorageOptions` | Interface | Die Store-Optionen plus `owner`. |

## Typen und Signaturen

```ts
// chord-postgres
export function postgresDatabase(options: PostgresDatabaseOptions): Promise<PostgresDatabase>
export function postgresBackend(options: PostgresDatabaseOptions): Promise<Backend>
export function openPostgresStore(options: PostgresStoreOptions, context: Context): Promise<PostgresStore>

export const DEFAULT_SCHEMA = "chord"
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000

export class PostgresDatabase {
  readonly schema: string
  close(): Promise<void>
  // plus chord's SqliteDatabase: exec, run, runCounted, get, all, transaction
}

export function isConnectionLoss(error: unknown): boolean
```

`Backend` und `Context` kommen aus `@earendil-works/chord`, `PostgresStore` ist chords `ChordStore` über
`Awaited<ReturnType<typeof openStore>>`.

```ts
// chord-postgres/pi-durable
export function postgresStorage(
  options: PostgresStorageOptions,
  context: Context,
): Promise<PostgresStorage>

export interface PostgresStorage extends Storage {
  readonly store: PostgresStore
  close(context: Context): Promise<void>
}
```

`Context` ist der aus `@earendil-works/chord/context`; einen eigenen `chord-postgres`-Context gibt es nicht.
`BACKGROUND_CONTEXT` aus diesem Modul ist das, was die Beispiele übergeben, und das, was ein Host auf Prozessebene
verwendet.

## Fehler

Alle fünf erweitern `Error` mit einem `name` auf den Klassennamen und einer Meldung mit dem Präfix `chord-postgres:`, eine
Logzeile sagt also, woher der Fehler kommt.

| Fehler | Wann | Was tun |
| --- | --- | --- |
| `StoreInUseError` | das Öffnen eines Schemas, das ein anderer Store offen hat, nach `waitForOwnerMs` (`schema`) | den anderen Store schließen, länger warten oder mit `readOnly` öffnen |
| `ConnectionLostError` | ein Statement, ein Commit, ein Rollback oder die Verbindung selbst meldet, dass die Verbindung weg ist (SQLSTATE `08xxx`, `57P0x` oder ein Socket-Errno), oder ein Transaktions-Pooler hat die Session gewechselt | das Datenbankobjekt schließen und ein neues öffnen; ein neuer Versuch auf demselben Objekt scheitert mit demselben Fehler |
| `ClosedError` | ein Aufruf auf einer geschlossenen Datenbank, ein Transaktions-Handle nach dem Ende seines Callbacks, oder ein Statement auf der Datenbank innerhalb ihrer eigenen Transaktion | die Aufrufreihenfolge korrigieren – das Transaktions-Handle innerhalb von `transaction` verwenden |
| `SchemaTooNewError` | die Adapter-Zeile des Schemas vermerkt eine höhere Version als dieser Build (`found`, `supported`) | chord-postgres aktualisieren |
| `UnsupportedSqlError` | die Dialektschicht hat ein Statement getroffen, das sie nicht kennt (`sql` trägt es) | melden: es heißt, chord erzeugt ein Konstrukt, das dieses Paket noch nicht übersetzt |

`isConnectionLoss(error)` ist das Prädikat hinter `ConnectionLostError`; exportiert, weil ein Host, der den
Store umhüllt, möglicherweise dieselbe Entscheidung braucht.

## Wo der Code liegt

- [`src/index.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/index.ts) – der Root-Einstiegspunkt und seine
  Re-Exports
- [`src/database.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/database.ts) – `PostgresDatabase`, die
  Optionen, der Latch
- [`src/pi-durable.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/pi-durable.ts) – der Storage-Wrapper
- [`src/errors.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/errors.ts) – die Fehler
