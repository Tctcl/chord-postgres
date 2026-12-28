---
title: Wie es funktioniert
description: Was chord von einem Store erwartet, wie dieser Adapter es auf Postgres bereitstellt und wo die beiden Unterschiede wehtun.
sidebar:
  order: 6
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

SQLite bekommt das aus einer Verbindung und einem Lock. Hier sind es eine Verbindung und eine serielle Queue: jedes `exec`, `run`,
`runCounted`, `get`, `all` und `transaction` wartet auf das davor, und eine Transaktion hält die Queue für ihren gesamten
Callback.

Zwei Abweichungen von chords SQLite-Adaptern, beide bewusst:

- **Die Datenbank aus ihrer eigenen Transaktion heraus aufzurufen, wird abgelehnt** (`ClosedError`, „use the transaction
  handle it passed“), statt sich selbst auf ewig hinten anzustellen. Der Vertrag beschreibt das Warten; ein klarer
  Fehler ist besser als ein Hänger.
- **Ein Transaktions-Handle ist nach dem Ende seines Callbacks ungültig**, genau wie der Vertrag es verlangt.

## Ein Besitzer pro Schema

chords Store hält seine letzte Seq und seinen ID-Allocator im Speicher. Ein zweiter Store auf demselben Schema würde
dieselben IDs vergeben, egal wie sauber die beiden ihre Transaktionen serialisieren. Das Öffnen eines Schemas nimmt
deshalb einen Lock, solange die Datenbank offen ist, und ein zweites Öffnen wird mit `StoreInUseError` abgelehnt:

```sql
SELECT pg_try_advisory_lock(hashtextextended('chord-postgres-owner:<schema>', 0));
```

**Der Lock liegt auf der Verbindung, die auch schreibt.** Der Adapter hält vom Öffnen bis zum Schließen genau eine
Verbindung. Wer den Lock verliert, hat diese Verbindung verloren und kann damit nicht mehr schreiben. Ein Lock auf einer
eigenen Verbindung könnte allein sterben, und dann würden zwei Stores schreiben, bis der erste es merkt.

Was das praktisch heißt:

- **Ein abgestürzter Prozess** gibt das Schema frei, sobald der Server seine Session beendet: sofort, wenn der Socket
  zugeht, nach höchstens etwa anderthalb Minuten, wenn der ganze Host weg ist. Dafür stellt der Adapter die TCP-Timeouts der Session
  ein; mit den Vorgaben von Linux kann es zwei Stunden dauern.
- **Ein Neustart, der sich mit dem alten Prozess überschneidet**, wartet mit `waitForOwnerMs` auf ihn.
- **Ein Transaktions-Pooler** (PgBouncer im Modus `transaction`, Neons `-pooler`-Host) verschiebt einen Client zwischen
  Server-Sessions und kann den Lock deshalb nicht tragen. Jede Transaktion prüft in ihrem ersten Round Trip, ob die
  Session noch die ist, die den Lock genommen hat, und scheitert sonst mit `ConnectionLostError`, bevor sie schreibt.
- **Ein Betrachter** öffnet mit `readOnly: true`. Er nimmt keinen Lock, Postgres lehnt seine Schreibzugriffe ab, und jede
  seiner Transaktionen liest einen Snapshot.

Welche Session ein Schema gerade besitzt:

```sql
SELECT a.pid, a.client_addr, a.application_name, a.backend_start
FROM pg_locks l JOIN pg_stat_activity a USING (pid)
WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
  AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('chord-postgres-owner:chord', 0);
```

## Die Schreibsperre

SQLites `BEGIN IMMEDIATE` nimmt die Schreibsperre, wenn die Transaktion beginnt. Postgres' `BEGIN` nimmt nichts,
`transaction(callback)` nimmt deshalb direkt danach einen Advisory Lock, im selben Round Trip:

```sql
BEGIN; SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('chord-postgres:<schema>', 0));
```

Mit einem Besitzer pro Schema konkurriert niemand mehr um diesen Lock, außer einem Prozess, auf dem noch ein
chord-postgres aus der Zeit vor dem Besitzer-Lock läuft. Deshalb bleibt er.

Wenn der Callback scheitert, wird die Transaktion zurückgerollt und derselbe Fehler erneut geworfen; scheitert auch das
Rollback, ist der Fehler ein `AggregateError`, wie der Vertrag es verlangt. Ist ein Statement gescheitert und der Callback
hat das verschluckt, beantwortet Postgres das `COMMIT` mit einem Rollback, und die Transaktion scheitert, statt
Schreibzugriffe zu melden, die es nicht gibt.

## Fail closed

Eine verlorene Verbindung ist für das Datenbankobjekt, das sie verloren hat, endgültig. Jeder spätere Aufruf wird mit
`ConnectionLostError` abgelehnt, bis du es schließt und ein neues öffnest.

Das ist Absicht. Ein Commit, dessen Verbindung gestorben ist, kann committet worden sein oder auch nicht, und der
ID-Allocator des Stores im Speicher erfährt die neue `next_id` nur aus der Antwort, die nie ankam – eine transparente
Neuverbindung könnte also eine ID herausgeben, die eine verlorene Transaktion schon benutzt hat. Außerdem hätte sie
zwischendurch den Lock auf das Schema aufgegeben. `close()` funktioniert immer, und so kommst du wieder heraus;
`onConnectionLost` sagt dir, wann. Den Code dazu findest du unter [Nach einer verlorenen Verbindung](../recovery/).

Der Adapter bemerkt eine verlorene Verbindung auf drei Wegen:

1. ein Statement scheitert mit einem Fehler aus der Verbindungsklasse (SQLSTATE `08xxx`, `57P0x`) oder einem
   Socket-Errno;
2. die Verbindung stirbt, während nichts darauf läuft (`'error'` am Client);
3. eine andere Server-Session beantwortet eine Transaktion als die, die den Lock genommen hat.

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

## Warum `pg`

`pg` (node-postgres) ist der Standardtreiber für Postgres in Node, und die meisten Werkzeuge rund um Postgres in Node
setzen darauf. Sein `types`-Hook pro Query macht aus Postgres' `int8` eine JavaScript-Zahl, ohne einen globalen Parser in
deinem Prozess zu verändern.

## Dateien

- [`src/database.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/database.ts) – die Schnittstelle,
  Transaktionen, der Latch, der Versionsschutz
- [`src/queue.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/queue.ts) – die serielle Queue
- [`src/catalog.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/catalog.ts) – `pg_catalog`-Introspektion,
  gecacht
- [`src/dialect.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/dialect.ts) – die Übersetzungsschicht
