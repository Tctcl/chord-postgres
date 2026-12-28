---
title: Wie es funktioniert
description: Was chord von einem Store erwartet, wie dieser Adapter es auf Postgres bereitstellt und wo die beiden Unterschiede wehtun.
sidebar:
  order: 4
---

chord definiert seinen Store als `SqliteDatabase`: fünf asynchrone SQL-Methoden (`exec`, `run`, `runCounted`, `get`,
`all`) plus `transaction` und `close`. Dieser Adapter implementiert diese Schnittstelle auf node-postgres, und die Arbeit
steckt an den vier Stellen, an denen sich Postgres nicht wie SQLite verhält.

Die Übersetzung des SQL selbst steht unter [Die SQL-Dialektschicht](../dialect/). Diese Seite handelt vom Verhalten.

## SQLite-Semantik, und was man Postgres sagen muss

chords SQL ist für SQLites Typ- und Vergleichsregeln geschrieben. Die mit sichtbaren Folgen:

| SQLite | Hier | Warum es zählt |
| --- | --- | --- |
| `TEXT` vergleicht in Byte-Reihenfolge | `text COLLATE "C"` | chord vergleicht Text nach Code Point und macht aus einem `prefix()` einen Bereich. Eine Locale-Collation würde Zeilen umsortieren und Prefix-Bereiche zerstören. |
| `INTEGER` ist 64 Bit | `bigint` | chords `int` ist eine sichere Ganzzahl; das `CHECK` auf ±2^53−1 bleibt. Postgres' `int8` kommt standardmäßig als String zurück – der Adapter parst es pro Query, ein Wert, den JavaScript nicht exakt halten kann, wirft also, statt Stellen zu verlieren. |
| `REAL` hat 8 Byte | `double precision` | Postgres' `REAL` hat 4 Byte und würde Stellen aus `num`-Spalten verlieren. |
| `bool` ist `0`/`1` | `bigint` + `CHECK (c IN (0, 1))` | chord liest `value === 1`; ein Postgres-`boolean` käme als `true` zurück. |
| `json(...)`-Spalten sind `TEXT` | `text`, unverändert | chord serialisiert und parst das JSON selbst; eine `jsonb`-Spalte würde ein geparstes Objekt zurückgeben und den Codec brechen. |
| `INSERT OR REPLACE` | `INSERT … ON CONFLICT (key) DO UPDATE` | Postgres rät kein Konflikt-Ziel, der Primärschlüssel wird also aus dem Katalog gelesen, einmal pro Tabelle. |
| skalares `max(a, b)` ist `NULL`, wenn ein Argument `NULL` ist | `CASE WHEN … IS NULL … ELSE GREATEST(a, b) END` | Postgres' `GREATEST` ignoriert `NULL`s, was einen gelöschten Wert in einen Wert verwandeln würde. |
| `PRAGMA encoding` | `SELECT 'UTF-8' AS encoding` | Der Adapter prüft beim Öffnen das echte Encoding des Servers und lehnt alles außer UTF-8 ab. |
| `sqlite_master` | eine View gleichen Namens über `pg_catalog` | chords Import fragt sie, ob der Store schon existiert. |
| DDL innerhalb einer Transaktion | unverändert | Postgres-DDL ist transaktional, die Migrationen von `evolveTable` committen oder rollen also mit ihrem Commit zurück. |

Alles, was die Dialektschicht nicht kennt, wirft `UnsupportedSqlError` mit dem Statement in der Meldung, statt an
Postgres geschickt zu werden.

## Eine Operation nach der anderen

Der `SqliteDatabase`-Vertrag von chord verlangt von einem Adapter, unabhängige Operationen und andere Transaktionen in
eine Queue zu legen, bis eine Transaktion fertig ist. Der Grund: der Store gibt rohe Reads heraus, während er Zustand im
Speicher hält – `lastSeq`, den ID-Allocator –, und er rückt diesen Zustand erst nach `COMMIT` weiter. Ein Read, der sich
vor dem Commit dazwischenschiebt, würde Zeilen sehen, die der Store noch nicht verbucht hat.

SQLite bekommt das aus einer Verbindung und einem Lock. Hier ist es eine serielle Queue: jedes `exec`, `run`,
`runCounted`, `get`, `all` und `transaction` wartet auf das davor, und eine Transaktion hält die Queue für ihren gesamten
Callback.

Zwei Abweichungen von chords SQLite-Adaptern, beide bewusst:

- **Die Datenbank aus ihrer eigenen Transaktion heraus aufzurufen, wird abgelehnt** (`ClosedError`, „use the transaction
  handle it passed“), statt sich selbst auf ewig hinten anzustellen. Der Vertrag beschreibt das Warten; ein klarer
  Fehler ist besser als ein Hänger.
- **Ein Transaktions-Handle ist nach dem Ende seines Callbacks ungültig**, genau wie der Vertrag es verlangt.

## Die Schreibsperre

SQLites `BEGIN IMMEDIATE` nimmt die Schreibsperre, wenn die Transaktion beginnt. Postgres' `BEGIN` nimmt nichts, ein
Prüfen-dann-Schreiben in einer Transaktion könnte sich also mit dem Commit eines anderen Schreibers verzahnen.

`transaction(callback)` nimmt deshalb direkt nach `BEGIN` einen Postgres-Advisory-Lock, im selben Round Trip:

```sql
BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('chord-postgres:<schema>', 0));
```

Der Lock wird bis `COMMIT` oder `ROLLBACK` gehalten, gilt für das Schema statt für eine Tabelle und funktioniert über
Prozesse hinweg: zwei Stores auf einem Schema serialisieren, statt sich zu verzahnen. Wenn der Callback scheitert, wird
die Transaktion zurückgerollt und derselbe Fehler erneut geworfen; scheitert auch das Rollback, ist der Fehler ein
`AggregateError`, wie der Vertrag es verlangt.

Das Öffnen des Schemas nimmt seinen eigenen Advisory Lock (`chord-postgres-open:<schema>`) um das `CREATE SCHEMA IF NOT
EXISTS` und die Buchführung des Adapters, damit zwei gleichzeitig startende Prozesse sich nicht in einen Fehler
hineinrennen.

## Fail closed

Eine verlorene Verbindung ist für das Datenbankobjekt, das sie verloren hat, endgültig. Jeder spätere Aufruf wird mit
`ConnectionLostError` abgelehnt, bis du es schließt und ein neues öffnest.

Das ist Absicht. Ein Commit, dessen Verbindung gestorben ist, kann committet worden sein oder auch nicht, und der
ID-Allocator des Stores im Speicher erfährt die neue `next_id` nur aus der Antwort, die nie ankam – eine transparente
Neuverbindung könnte also eine ID herausgeben, die eine verlorene Transaktion schon benutzt hat. Ein `pg`-Pool würde sich
normalerweise für dich neu verbinden; dieser Adapter rastet stattdessen ein. `close()` funktioniert immer, und so kommst
du wieder heraus.

Der Adapter bemerkt eine verlorene Verbindung auf vier Wegen:

1. ein Statement scheitert mit einem Fehler aus der Verbindungsklasse (SQLSTATE `08xxx`, `57P0x`) oder einem
   Socket-Errno;
2. der Pool meldet den Tod einer idle Verbindung (`'error'` am Pool, das `pg` ausgibt, wenn kein Aufruf wartet);
3. die Verbindung stirbt, während sie vergeben ist, zwischen zwei Statements einer Transaktion (`'error'` am Client);
4. ein Rollback scheitert.

`isConnectionLoss(error)` ist diese Einordnung, exportiert, damit ein Host dieselbe Regel anwenden kann. Der Test, der
den Latch beweist, tötet das eigene Backend des Adapters mit `pg_terminate_backend`; er injiziert den echten Fehler,
keinen simulierten.

## Der Schutz gegen eine zu neue Schema-Version

Der Adapter führt seine eigene Buchführung im Schema, neben chords Tabellen, in `chord_postgres_adapter`: eine Zeile,
eine Spalte `version`. Beim Öffnen schreibt er Version `1` oder prüft sie.

Vermerkt die Zeile eine neuere Version, als das Binary unterstützt, wirft das Öffnen `SchemaTooNewError` (mit `found` und
`supported`), und es wird kein Statement gegen den Store ausgeführt. Das Ablehnen ist der Punkt: ein neuerer Store kann
eine Spalte haben, die ein älterer Adapter beim nächsten Schreiben still fallenlassen würde. Die Lösung ist, dieses
Paket zu aktualisieren, nicht die Zeile zu löschen.

## Die eine Anweisung, deren Fehlschlag erwartet wird

Postgres bricht eine Transaktion bei jedem Fehler ab; SQLite lässt sie benutzbar. chords Store verträgt genau einen
Fehlschlag – die Probe auf sein eigenes Schema, in `store/schema.js`, das den Fehler `catch`t und daraus „diese Datenbank
enthält keinen Store“ macht.

Während `importStore` ist diese Probe das erste Statement der Transaktion, sie scheitern zu lassen würde also den Import
scheitern lassen. Der Adapter erkennt die Probe (sie ist das einzige Statement, das `pragma_encoding` erwähnt) und
beantwortet sie aus dem Katalog: ist `chord_store_schema` oder `chord_meta` keine Tabelle im Schema, gibt er
`SELECT 1 WHERE false` zurück – keine Zeilen, was genau das ist, was chords `catch` erzeugt.

Alles andere behält Postgres' Semantik, denn ein gescheitertes Statement still zu schlucken ist der Weg, auf dem ein
Store ein Write verliert.

## Was es kostet

Gemessen mit `test/statement-budget.test.ts` gegen Postgres 18 auf localhost:

| Operation | Statements |
| --- | --- |
| Commit eines chord-Stores, 1 Zeile | **4** (`BEGIN`+Lock, `INSERT … ON CONFLICT`, `UPDATE chord_meta`, `COMMIT`) |
| Commit eines chord-Stores, 5 Zeilen | **8** (dieselben 3 + eines pro Zeile) |
| `readTransaction` mit zwei Reads | **4** (`BEGIN`+Lock, zwei Reads, `COMMIT`) |
| pi-durable `commit()` eines Eintrags (inklusive Prüfungen) | **7–8** |
| pi-durable `commit()` von fünf Einträgen | **18** |

Der Aufwand ist konstant: drei Statements pro Transaktion plus eines pro geschriebener Zeile. Nichts fragt den Katalog
pro Statement, und kein Statement versteckt sich hinter einem Savepoint.

## Dateien

- [`src/database.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/database.ts) – die Schnittstelle,
  Transaktionen, der Latch, der Versionsschutz
- [`src/queue.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/queue.ts) – die serielle Queue
- [`src/catalog.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/catalog.ts) – `pg_catalog`-Introspektion,
  gecacht
- [`src/dialect.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/dialect.ts) – die Übersetzungsschicht
