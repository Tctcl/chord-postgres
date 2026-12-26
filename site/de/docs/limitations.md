---
title: Grenzen
description: Was chord-postgres nicht macht und welche Annahmen es über chord, die Datenbank und deinen Prozess trifft.
sidebar:
  order: 7
---

Das sind die Grenzen, die ich kenne. Jede ist eine Design-Entscheidung oder eine Annahme, kein Bug, der still auf eine
Korrektur wartet.

## Der Dialekt ist geprüft, nicht garantiert

Der Übersetzer behandelt genau die Statements, die der Store von chord 1.12.0 erzeugt (plus die
Dokument-Adress-Migration von pi-durable 1.8). Ein chord-Release, das ein neues Konstrukt erzeugt, lässt dieses Paket
`UnsupportedSqlError` werfen, statt falsch zu schreiben. Das ist der
[Pflegevertrag](../compatibility-and-maintenance/#die-annahme-hinter-der-pflege), und deshalb ist der Peer-Bereich auf
einen getesteten festgelegt.

Dasselbe gilt für SQL, das du selbst schreibst: DDL, die durch `exec` geht, kann funktionieren, aber nur für die
Konstrukte, die chord erzeugt, gibt es eine Regel und einen Testfall dahinter.

## Ein Schreiber pro Store

chord setzt einen Schreiber pro Session voraus: zwei `openPostgresStore`-Aufrufe auf einem Schema beschädigen die Zeilen
des jeweils anderen nicht (der Advisory Lock serialisiert sie), aber ihr `lastSeq` und ihr ID-Allocator im Speicher
gehören jeweils dem eigenen Store, ihre Metadaten-Zeile gilt also nach dem Prinzip „wer zuletzt schreibt, gewinnt“.

Nimm einen Store pro Schema und öffne stattdessen mehrere *Storages* darauf (`StoreStorage.open(store, owner, context)`
aus `@earendil-works/pi-durable/storage/store`).

## Die Server-Encoding muss UTF-8 sein

Eine Datenbank, deren Server-Encoding nicht UTF-8 ist, lässt sich nicht verwenden: die `COLLATE "C"`-Reihenfolge, auf
die chord sich verlässt, würde nicht zu seinem Code-Point-Vergleich passen. Postgres' Vorgabe (`UTF8`) ist in Ordnung,
und das Öffnen des Stores scheitert bei allem anderen, statt mit einer Vergleichsreihenfolge zu laufen, die er nicht
einhalten kann.

## `COLLATE "C"` gilt pro Spalte

Es kommt aus der DDL des Adapters. Eine Spalte, die etwas anderes zu einem chord-Store hinzufügt – ein
handgeschriebenes `ALTER TABLE`, eine Migration des Hosts selbst –, hat es nicht, und Text in dieser Spalte wird in der
Standard-Collation der Datenbank verglichen.

## Text ist UTF-8-Byte-Reihenfolge, oder nichts

Die Folge der beiden Punkte darüber: chords `compareText` und `prefixUpperBound` setzen die Code-Point-Reihenfolge
voraus, und die gibt `COLLATE "C"` für UTF-8. Eine case-insensitive Collation oder eine Locale-Collation würde Zeilen
umsortieren und einen `prefix()`-Bereich zerstören.

## Identifier über 63 Byte werden abgelehnt

Postgres kürzt einen längeren Identifier still, was zwei Tabellen zu einer verschmelzen würde, deshalb lehnt der Adapter
ihn ab. Ein längerer Owner- oder Tabellenname scheitert schon bei der Deklaration: bei pi-durable ist `owner` auf 38
Zeichen begrenzt, weil der längste Name, den es deklariert, `<owner>:entries:conversation` ist.

## Verschachtelte `transaction`-Aufrufe hängen, wenn sie nicht das Handle nehmen

Die Datenbank aus ihrer eigenen Transaktion heraus aufzurufen, wird mit `ClosedError` abgelehnt, statt sich selbst hinten
anzustellen – eine Abweichung von der Beschreibung des Vertrags und eine bewusste: ein klarer Fehler ist besser als ein
Hänger. Verschachtelte Arbeit läuft über das Transaktions-Handle, das der Callback bekommt.

## Eine verlorene Verbindung ist für dieses Datenbankobjekt endgültig

Es gibt keine transparente Neuverbindung. Nach `ConnectionLostError` ist das Objekt erledigt: schließe es und öffne ein
neues. Ein Commit, dessen Verbindung gestorben ist, kann committet worden sein oder auch nicht, und der ID-Allocator des
Stores im Speicher würde es nicht erfahren.

## `pg` ist ein Peer deines Prozesses, nicht dieses Pakets

`pg` ist hier eine normale Abhängigkeit, aber Node löst pro Prozess eine Kopie auf, und darauf kommt es an: wenn dein
Host schon eine andere `pg`-Hauptversion installiert hat, prüfe sie gegen den `dependencies`-Bereich dieses Pakets. Ein
`Pool`, den du übergibst, gehört deinem `pg`, und die Type Guards sind strukturell, eine unpassende Hauptversion kann also
kompilieren und sich trotzdem anders verhalten.

## Was hier noch fehlt

- Kein eigenes Migrationswerkzeug: das Schema des Stores entwickelt sich über chords `evolveTable`, und dieses Paket
  legt nichts darüber.
- Kein Pooling über einen `pg`-Pool pro Datenbankobjekt hinaus, und keine Read Replicas.
- Keine Unterstützung für Listener/Notifications, keine Hooks für logische Replikation.
- Keine Aussage über Postgres 15 oder älter. Die Suites laufen auf 16 bis 19, dieser Bereich ist also getestet; alles
  darunter ist ungeprüft statt verboten.
