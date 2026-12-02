---
title: Optionen
description: Verbindung, Pool, Schema, Poolgröße und Statement-Timeout, die jeder Einstiegspunkt nimmt, plus der owner von pi-durable.
sidebar:
  order: 3
---

Jeder Einstiegspunkt nimmt dieselben Datenbank-Optionen. `postgresStorage` fügt `owner` hinzu; `openPostgresStore` fügt
`outbox` hinzu.

## Datenbank-Optionen

| Option | Vorgabe | Was sie macht |
| --- | --- | --- |
| `connection` | — | Ein `postgres://…`-Verbindungsstring. Genau eine von `connection` und `pool` ist erforderlich. |
| `pool` | — | Ein vorhandener node-postgres-`Pool`. Er darf nur diesem Adapter gehören (siehe [Session-Einstellungen](#session-einstellungen)). |
| `schema` | `"chord"` | Das Postgres-Schema, in dem der Store liegt. Wird angelegt, wenn es fehlt. Ein einfacher Identifier (`[A-Za-z_][A-Za-z0-9_$]*`). |
| `poolSize` | `4` | Das `max` des Pools, wenn dieser Adapter den Pool anlegt. |
| `statementTimeoutMs` | `30000` | Das `statement_timeout` von Postgres für die Statements dieses Adapters; `0` schaltet es ab. Ein hängender Commit soll den Store scheitern lassen, nicht hängen. |

Die Prüfung passiert einmal, an der Tür, bevor eine Verbindung genommen wird:

- weder `connection` noch `pool` → `TypeError`
- beide → `TypeError`
- ein `schema`, das kein einfacher Identifier ist → `TypeError`, mit dem Wert in der Meldung
- `poolSize` unter 1, oder `statementTimeoutMs` unter 0, oder eines davon keine ganze Zahl → `RangeError`

## Store-Optionen

`PostgresStoreOptions` sind die Optionen der Datenbank plus:

| Option | Was sie macht |
| --- | --- |
| `outbox` | `true` schaltet chords Outbox ein, `false` schaltet sie aus; ohne Angabe bleibt die gespeicherte Einstellung des Stores, wie sie war. Wird als drittes Argument direkt an `openStore` durchgereicht. |

`postgresBackend` und `postgresDatabase` nehmen sie nicht: `outbox` gehört zu `openStore`, dort setzt du sie also mit
`postgresBackend` und deinem eigenen `openStore(backend, context, { outbox: true })`.

## Der owner von pi-durable

`postgresStorage` nimmt die Store-Optionen plus eine:

| Option | Was sie macht |
| --- | --- |
| `owner` | Der Name, unter dem die Tabellen von pi-durable liegen, als `"<owner>:<table>"`. pi-durables Regel dafür ist `[a-z0-9@/._~-]+`. Der längste Name, den es deklariert, ist `<owner>:entries:conversation`, ein Owner mit mehr als 38 Zeichen überschreitet also Postgres' Grenze von 63 Byte pro Identifier und wird abgelehnt, wenn die Tabellen deklariert werden. |

`owner` ist kein Schema. Mehrere Owner können sich einen Store teilen: öffne den Store mit `openPostgresStore` und rufe
pi-durables `StoreStorage.open(store, owner, context)` einmal pro Owner auf.

## Session-Einstellungen

Auf jeder Verbindung, die der Adapter nutzt, führt er aus:

```sql
SET search_path TO "<schema>"
SET statement_timeout = <statementTimeoutMs>   -- only when the timeout is not 0
```

Beide sind `SET` auf der Session, in einem Round Trip, und sie werden pro Verbindung gemerkt, damit sie nicht für jedes
Statement neu abgesetzt werden.

`search_path` ist das, was chords unqualifizierte Tabellennamen im Schema des Adapters landen lässt, es ist also nicht
optional – und deshalb muss ein `pool`, den du übergibst, allein diesem Adapter gehören. Mit einem Verbindungsstring legt
der Adapter seinen eigenen Pool an (und schließt ihn), das betrifft also nur einen geliehenen.

## Skalierung

- Ein Store pro Schema. Mehrere `openPostgresStore`-Aufrufe auf einem Schema serialisieren über den Advisory Lock und
  beschädigen keine Zeilen, aber jeder Store hält sein eigenes `lastSeq` und seinen eigenen ID-Allocator im Speicher,
  ihre Metadaten-Zeile gilt also nach dem Prinzip „wer zuletzt schreibt, gewinnt“. Öffne stattdessen mehrere Storages auf
  einem Store.
- Ein Prozess, ein Pool: die Poolgröße ist die Nebenläufigkeit, die dieser Adapter nutzt, und die Queue serialisiert
  darüber. Ein größerer Pool macht einen einzelnen Store nicht schneller, weil eine Transaktion die Queue für ihren
  gesamten Callback hält.
- Das voreingestellte Schema ist `chord`, nicht `public`, ein Store teilt sich also nie einen Namensraum mit den Tabellen
  einer Anwendung.
