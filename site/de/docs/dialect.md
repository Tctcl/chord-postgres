---
title: Die SQL-Dialektschicht
description: Jedes SQLite-Konstrukt, das chord erzeugt, was daraus auf Postgres wird und jedes Konstrukt, das der Übersetzer ablehnt.
sidebar:
  order: 7
---

chords Store erzeugt SQLite-SQL. Dieses Paket lässt dieses SQL auf Postgres laufen, also muss jedes Konstrukt, das er
erzeugt, übersetzt werden – oder abgelehnt. Diese Seite ist die vollständige Liste.
[`src/dialect.ts`](https://github.com/Tctcl/chord-postgres/blob/main/src/dialect.ts) ist der Code: `CONSTRUCTS` dort ist
die maschinenlesbare Kopie der Tabelle unten, und `src/dialect.test.ts` hat einen Fall pro Konstrukt plus die lauten
Fehlschläge.

Vier Regeln bestimmen das Modul:

1. **Ein Übersetzer, kein Parser.** Das Statement wird tokenisiert, quotierte Identifier und String-Literale werden also
   nie umgeschrieben. Jede Regel passt auf eine *Statement-Form*, von der bekannt ist, dass chord sie erzeugt, und zwar
   auf Token.
2. **Laut scheitern.** Alles, was die Regeln überlebt und immer noch SQLite-spezifisch ist (`?`, `STRICT`, `WITHOUT
   ROWID`, `json_each`, `json_extract`, `GLOB`, `AUTOINCREMENT`, ein `PRAGMA`), wirft `UnsupportedSqlError` mit dem
   Statement in der Meldung. Raten ist der eine Fehlermodus, den sich eine Übersetzungsschicht nicht leisten kann:
   falsch übersetztes SQL abzuschicken schreibt die falsche Zeile, statt einen Test scheitern zu lassen.
3. **Typnamen werden case-sensitiv verglichen.** `TEXT`, `INTEGER` und `REAL` sind die Schreibweisen, die chords Generator
   erzeugt, ein Wort in Großbuchstaben ist also chords, und eines in Kleinbuchstaben – etwa handgeschriebene DDL, die
   durch `exec` geht – bleibt so, wie der Aufrufer es geschrieben hat. Ohne diese Regel würde aus `text COLLATE "C"` ein
   `text COLLATE "C" COLLATE "C"`.
4. **Ein Statement, ein Round Trip.** Keine Regel kostet ein zweites Statement. Was eine Transaktion kostet, steht unter
   [Wie es funktioniert](../how-it-works/#was-es-kostet).

## Die Konstrukte

Wo die Spalte `where` eine Datei aus chord zitiert, ist es `dist/` von chord 1.12.0.

| # | SQLite-Konstrukt | Wird zu | Wo chord es erzeugt |
| --- | --- | --- | --- |
| 1 | `?`-Platzhalterpositionen | `$1`, `$2`, … von links nach rechts durchnummeriert, gezählt außerhalb von Literalen und quotierten Identifiern | jedem Statement |
| 2 | `INSERT OR REPLACE INTO t (c…) VALUES (…)` | `INSERT … ON CONFLICT (key) DO UPDATE SET c = EXCLUDED.c`; der Key wird einmal pro Tabelle aus `pg_catalog` gelesen | `store/sql.js` (`putSql`, jedes `put`), `store/catalog.js` |
| 3 | `INSERT OR IGNORE INTO t …` | `INSERT … ON CONFLICT DO NOTHING` | `sqlite/migrations.js` |
| 4 | `x IN (SELECT value FROM json_each(?))` | `x = ANY(?::<column type>[])`, als JavaScript-Array gebunden | `store/sql.js` (`whereSql`, `inArray`) |
| 5 | `l<N>(value) AS MATERIALIZED (SELECT value FROM json_each(?))` | dieselbe CTE über `jsonb_array_elements_text(?::jsonb)` | `store/read-plan.js` (`PlanShape.armsText`, eine Seite innerhalb eines aufgelisteten Keys) |
| 6 | `x IN (SELECT value FROM l<N> [WHERE value …])` | dasselbe Sub-Select, jedes `value` auf die Art von `x` gecastet (`::bigint`, für Text `COLLATE "C"`) | `store/read-plan.js` (die Listen-Lesungen der Arme) |
| 7 | `SELECT j.key AS "~at", … FROM json_each(?) AS j JOIN t ON t.k = json_extract(j.value, '$[n]')` | `jsonb_array_elements(?::jsonb) WITH ORDINALITY AS j(value, ordinality)`, `(j.ordinality - 1)`, `(j.value->>n)::<Typ von t.k>` | `store/sql.js` (`getManyColumns`), `store/cache-step.js` (das Zurücklesen einer gecachten Tabelle) |
| 8 | `x GLOB 'pre*'` | `x LIKE 'pre%'`; ein Muster mit `?`, `[…]`, `%`, `_` oder einem Backslash wird abgelehnt | `storage/store/migrations.js` von `@earendil-works/pi-durable` (die Kandidaten der Dokument-Adressen) |
| 9 | ein unäres `+` an einem Wert (`LIMIT +?`, `+"c" = ?`) | der Wert selbst – SQLites No-op-Plus, das Postgres nur für Zahlen hat | `BOUND_LIMIT` (`store/engine.js`, `store/outbox.js`, `store/export.js`, `store/read-plan.js`, `store/sql.js`), `store/cache-index.js` (`heldConditions`) |
| 10 | skalares `max(a, b)` / `min(a, b)` | `CASE WHEN a IS NULL OR b IS NULL THEN NULL ELSE GREATEST(a, b) END` (SQLites NULL-Regel) | `store/sql.js` (`exprSql`) |
| 11 | `CROSS JOIN t AS p ON …` | `INNER JOIN t AS p ON …` – Postgres erlaubt keine Join-Bedingung an einem `CROSS JOIN` | `store/read-plan.js` (`fromClause`, ein verknüpftes Spalten-Set) |
| 12 | `TEXT`-Spalten | `text COLLATE "C"` – chord vergleicht Text nach Code Point, und das ist die UTF-8-Byte-Reihenfolge. Nur in Großbuchstaben erkannt, handgeschriebene DDL im selben `exec` behält also ihre eigene Schreibweise | `store/sql.js` (`columnSql`), `store/schema.js` |
| 13 | `INTEGER`-Spalten und -Keys | `bigint` (chords `int` ist eine sichere Ganzzahl; das `CHECK` auf ±2^53−1 bleibt) | `store/sql.js`, `store/schema.js` |
| 14 | `REAL`-Spalten | `double precision` – Postgres' `REAL` ist `float4` und würde Stellen verlieren | `store/sql.js` (`num`-Spalten) |
| 15 | `json(...)`-Spalten | `text`, unverändert: chord speichert serialisiertes JSON und parst es beim Lesen | `store/sql.js`, `store/rows.js` |
| 16 | `bool`-Spalten | `bigint` mit `CHECK (c IN (0, 1))` – chord liest `value === 1`, nie ein Postgres-`boolean` | `store/sql.js`, `store/rows.js` (`decodeScalar`) |
| 17 | `STRICT`, `WITHOUT ROWID` | entfernt | `store/sql.js` (`createTableSql`), `store/schema.js`, `sqlite/migrations.js` |
| 18 | `PRAGMA encoding` | `SELECT 'UTF-8' AS encoding` | `store/schema.js` (`applyStoreSchema`) |
| 19 | `pragma_encoding` (eine Tabellenfunktion in einem `FROM`) | `(SELECT 'UTF-8'::text AS encoding)` | `store/schema.js` (`CURRENT_META`) |
| 20 | `sqlite_master` | eine Kompatibilitäts-View über `pg_catalog`, im Schema des Adapters angelegt | `store/import.js` (die Prüfung „das Backend enthält schon einen Store“) |
| 21 | `count(*) AS count`, `max(id)`, jedes andere `int8` | eine JavaScript-Zahl – ein `pg`-Type-Parser wandelt `int8` pro Query um; außerhalb des sicheren Bereichs wirft er | `store/read-plan.js` (`count`), pi-durables `SELECT max("id")` |
| 22 | `BEGIN IMMEDIATE`, die Schreibsperre | `BEGIN` + `pg_advisory_xact_lock` auf das Schema, in einem Round Trip | chords eigenen SQLite-Adaptern (`sqlite/node.js`); der Store setzt einen Schreiber pro Session voraus |
| 23 | DDL innerhalb einer Transaktion | unverändert – Postgres-DDL ist transaktional, `evolveTable` committet oder rollt also mit seinem Commit zurück | `store/table-writes.js` |

## Konstrukte, die keine Übersetzung brauchen

Hier aufgeführt, weil „es funktioniert“ eine Behauptung ist, die man prüfen sollte, und weil ein künftiges chord-Release
sie aufhören lassen könnte, wahr zu sein:

| Form | Wo |
| --- | --- |
| `SELECT … WHERE … ORDER BY "col" ASC, "id" ASC LIMIT $n` | `store/sql.js` (`TableSql.select`), `store/read-plan.js` |
| Zeilenwert-Vergleich `("a", "b") > ($1, $2)` | `store/sql.js` (`select` hinter einem Cursor), `store/export.js` |
| `EXISTS (SELECT 1 FROM "t" AS e0 WHERE e0."x" = t."y")` | `store/read-plan.js` (`existsSql`) |
| `x IN (SELECT …)`, das nicht das `json_each`-Idiom ist (die Migrationskandidaten von pi-durable 1.8) | `storage/store/migrations.js` von `@earendil-works/pi-durable` |
| `WITH … AS MATERIALIZED (…) SELECT * FROM (SELECT … UNION ALL SELECT …) ORDER BY … LIMIT +$n` | `store/read-plan.js` (`PlanShape.armsText`); Postgres 12+ hat materialisierte CTEs, und ein Sub-Select in `FROM` braucht keinen Alias |
| `SELECT 1 AS found … LIMIT 1` (die Probe) | `store/read-plan.js`, `store/host-data.js` |
| `SELECT count(*) AS count …` | `store/read-plan.js` (`count`) |
| partielle Indizes (`CREATE INDEX … WHERE retired_at IS NULL`) | `store/schema.js` |
| `substr(x, 1, ?)`, `\|\|`, `coalesce`, `CASE WHEN`, `+`, `-` | `store/sql.js` (`exprSql`) |
| `ALTER TABLE … RENAME/ADD/DROP COLUMN` | `store/table-writes.js` |
| `DELETE … WHERE`, `UPDATE … SET … WHERE` mit `runCounted` (= `rowCount`) | `store/sql.js`, `store/engine.js` |
| `SELECT DISTINCT owner FROM … WHERE host = $1` | `store/host-data.js` |
| `TRIM`te String-Literale (`'base'`, `'delta'`, `'none'`) | `store/engine.js`, `store/schema.js` |

## Konstrukte, die abgelehnt werden

Jedes davon ist ein bewusstes `UnsupportedSqlError`, mit dem Statement in der Meldung:

| Abgelehnt | Warum |
| --- | --- |
| ein `?`, das der Übersetzer nicht durchnummeriert hat, oder eine Abweichung zwischen Platzhaltern und Bindungen | den falschen Wert an die falsche Spalte zu binden ist schlimmer als zu scheitern |
| jedes `PRAGMA` außer `encoding` | hat auf Postgres keine Bedeutung |
| `IN (…)` mit einer Literalliste außerhalb einer Tabellendefinition | das einzige literale `IN`, das chord erzeugt, ist ein `bool`-`CHECK` |
| ein `GLOB`-Muster mit `?`, `[…]`, `%`, `_` oder einem Backslash | `LIKE` liest diese anders als `GLOB`, es würde also die falschen Zeilen wählen |
| ein `json_extract`, das nicht `json_extract(j.value, '$[n]')` ist, oder eines, das mit einer Key-Spalte verglichen wird, die der Katalog nicht typisieren kann | der Cast des Elements wäre geraten |
| eine Listen-CTE (oder Listen-Lesung), deren Rumpf nicht die Form ist, die `store/read-plan.js` erzeugt, oder ein `value` einer Art ohne Cast | dasselbe |
| ein `INSERT OR REPLACE`, das die Key-Spalte der Tabelle auslässt oder eine Tabelle nennt, die der Katalog nicht beschreiben kann | das Konflikt-Ziel wäre geraten |
| ein `inArray` auf einer Spalte, deren Typ der Adapter nicht kennt, oder mit einer Bindung, die kein JSON-Array dieses Typs ist | der Array-Cast wäre geraten |
| ein Identifier länger als 63 Byte, in DDL | Postgres kürzt ihn still, was zwei Tabellen zu einer verschmilzt |
| `STRICT`, `WITHOUT`, `json_each`, `json_extract`, `GLOB`, `AUTOINCREMENT` außerhalb eines Statements, das die Regeln umgeschrieben haben | ein Konstrukt, das ein künftiges chord-Release hinzufügt |
| ein nicht abgeschlossener quotierter Wert oder ein Zeichen, das der Tokenizer nicht kennt | es lässt sich nicht sicher übersetzen |

## Die zwei Stellen, an denen der Unterschied nicht textuell ist

**Ein gescheitertes Statement bricht seine Transaktion ab.** SQLite lässt die Transaktion nach einem Fehler benutzbar;
Postgres nicht, und jedes spätere Statement scheitert mit `current transaction is aborted`, bis ein Rollback kommt. chords
Store verträgt genau einen Fehlschlag – `currentMeta` in `store/schema.js` liest seine Metadaten über ein Statement, das
`pragma_encoding` joint, und `catch`t den Fehler und macht daraus „diese Datenbank enthält keinen Store“. Während
`importStore` ist diese Probe das *erste* Statement der Transaktion, sie scheitern zu lassen würde also den Import
scheitern lassen. Der Adapter erkennt die Probe deshalb (sie ist das einzige Statement, das `pragma_encoding` erwähnt)
und beantwortet sie aus dem Katalog: ist `chord_store_schema` oder `chord_meta` keine Tabelle im Schema, gibt er
`SELECT 1 WHERE false` zurück – keine Zeilen, was genau das ist, was chords `catch` erzeugt. Alles andere behält
Postgres' Semantik, denn ein gescheitertes Statement still zu schlucken ist der Weg, auf dem ein Store ein Write
verliert.

**Die Schreibsperre.** SQLites `BEGIN IMMEDIATE` nimmt die Schreibsperre am Anfang einer Transaktion. Postgres hat kein
Äquivalent, `transaction()` nimmt also direkt nach `BEGIN`
`pg_advisory_xact_lock(hashtextextended('chord-postgres:<schema>', 0))` – im selben Round Trip, als
`BEGIN; SELECT pg_advisory_xact_lock(…)`. Der Lock wird bis `COMMIT` gehalten, genau die Garantie, die das
Prüfen-dann-Schreiben-Muster des Stores braucht, und er gilt pro Schema statt pro Tabelle. Einen zweiten Store hält schon
der Besitzer-Lock draußen; dieser hier deckt auch einen Prozess aus der Zeit davor ab.

## Ein Konstrukt hinzufügen

Wenn ein chord-Release etwas Neues erzeugt, ist der Port mechanisch:

1. Die Regel in die Pipeline von `translate` in `src/dialect.ts` einfügen, mit der Statement-Form, auf die sie passt.
2. Ihren Eintrag in `CONSTRUCTS` ergänzen (die Tabelle oben spiegelt ihn, und ein Test prüft, dass es einen Eintrag pro
   Konstrukt gibt).
3. Einen Fall in `src/dialect.test.ts` ergänzen – einen, der scheitern würde, wenn die Regel danebengreift, nicht nur
   einen, der sie ausführt.
4. Alles, was der Store jetzt erzeugt, in `test/store.test.ts` oder `test/conformance.test.ts` ergänzen, je nachdem,
   welche Suite es erreicht.

Dieselbe Liste steht in den [docs/dialect.md](https://github.com/Tctcl/chord-postgres/blob/main/docs/dialect.md) des
Repositorys, die sich mit dem Code bewegt.
