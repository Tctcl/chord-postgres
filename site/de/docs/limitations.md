---
title: Grenzen
description: Was chord-postgres nicht macht und welche Annahmen es über chord, die Datenbank und deinen Prozess trifft.
sidebar:
  order: 8
---

Das sind die Grenzen, die ich kenne. Jede ist eine Design-Entscheidung oder eine Annahme, kein Bug, der still auf eine
Korrektur wartet.

## Der Dialekt ist geprüft, nicht garantiert

Der Übersetzer behandelt genau die Statements, die der Store von chord 1.12.0 erzeugt (plus die
Dokument-Adress-Migration von pi-durable). Ein chord-Release, das ein neues Konstrukt erzeugt, lässt dieses Paket
`UnsupportedSqlError` werfen, statt falsch zu schreiben. Das ist der
[Pflegevertrag](../compatibility-and-maintenance/#die-annahme-hinter-der-pflege), und deshalb ist der Peer-Bereich auf
einen getesteten festgelegt.

Dasselbe gilt für SQL, das du selbst schreibst: DDL, die durch `exec` geht, kann funktionieren, aber nur für die
Konstrukte, die chord erzeugt, gibt es eine Regel und einen Testfall dahinter.

## Ein Schreiber pro Store

Ein Schema hat immer nur einen Besitzer. Ein zweiter Store wird mit `StoreInUseError` abgelehnt, weil jeder seine letzte
Seq und seinen ID-Allocator im Speicher hält und beide dieselben IDs vergeben würden. Dieses Paket macht aus einem Harness
kein System mit mehreren Schreibern.

- **Mehrere Agents oder Owner in einem Prozess:** öffne mehrere *Storages* auf einem Store (`StoreStorage.open(store,
  owner, context)` aus `@earendil-works/pi-durable/storage/store`).
- **Ein zweiter Prozess, der nur zuschaut:** öffne ihn mit `readOnly: true`.
- **Rolling Deploys:** eine neue Instanz kann den Store erst öffnen, wenn die alte ihn geschlossen hat. Stoppe erst die
  alte (`strategy: Recreate` in Kubernetes) und gib der neuen ein `waitForOwnerMs`. Ein Deploy, der die alte Instanz
  behält, bis die neue gesund ist, wartet auf sich selbst.

Ein Prozess mit chord-postgres 0.6 oder älter kennt den Besitzer-Lock nicht und wird nicht abgelehnt. Stoppe solche
Prozesse beim Update zuerst.

## Eine direkte Verbindung oder ein Session-Pool

Der Besitzer-Lock gehört zu einer Postgres-Session. Ein Transaktions-Pooler (PgBouncer mit `pool_mode = transaction`,
Neons `-pooler`-Host, Supabase auf Port 6543) verschiebt Clients zwischen Sessions und lässt sich nicht verwenden.
Verbinde dich direkt oder über einen Pooler im Session-Modus. Der Adapter erkennt die falsche Sorte, sobald eine
Transaktion bei einer anderen Session landet, und hält an, bevor er schreibt.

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

## Indizierter Text ist auf etwa 2.700 Byte begrenzt

Postgres lehnt einen Indexeintrag über 2.704 Byte ab, SQLite kennt keine solche Grenze. Sie gilt für alle Spalten eines
Schlüssels oder Index zusammen: IDs, Arten und Schlüssel von Dokumenten und die `requestId` von pi-durable. Ein längerer
Wert lässt den Commit scheitern, und nichts wird gespeichert. Nachrichtentexte und andere Inhalte sind nicht indiziert
und nicht betroffen.

## Verschachtelte `transaction`-Aufrufe hängen, wenn sie nicht das Handle nehmen

Die Datenbank aus ihrer eigenen Transaktion heraus aufzurufen, wird mit `ClosedError` abgelehnt, statt sich selbst hinten
anzustellen – eine Abweichung von der Beschreibung des Vertrags und eine bewusste: ein klarer Fehler ist besser als ein
Hänger. Verschachtelte Arbeit läuft über das Transaktions-Handle, das der Callback bekommt.

## Eine verlorene Verbindung ist für dieses Datenbankobjekt endgültig

Es gibt keine transparente Neuverbindung. Nach `ConnectionLostError` ist das Objekt erledigt: schließe es und öffne ein
neues, wie unter [Nach einer verlorenen Verbindung](../recovery/) beschrieben. Ein Commit, dessen Verbindung gestorben ist, kann committet worden sein oder auch nicht, und der ID-Allocator des
Stores im Speicher würde es nicht erfahren.

## `pg` ist ein Peer deines Prozesses, nicht dieses Pakets

`pg` ist hier eine normale Abhängigkeit, aber Node löst pro Prozess eine Kopie auf, und darauf kommt es an: wenn dein
Host schon eine andere `pg`-Hauptversion installiert hat, prüfe sie gegen den `dependencies`-Bereich dieses Pakets. Ein
`Pool`, den du übergibst, gehört deinem `pg`, und die Type Guards sind strukturell, eine unpassende Hauptversion kann also
kompilieren und sich trotzdem anders verhalten.

## Was hier noch fehlt

- Kein eigenes Migrationswerkzeug: das Schema des Stores entwickelt sich über chords `evolveTable`, und dieses Paket
  legt nichts darüber.
- Kein Connection-Pooling: eine Verbindung pro offenem Store. Keine Read Replicas.
- Keine Unterstützung für Listener/Notifications, keine Hooks für logische Replikation.
- Keine Aussage über Postgres 15 oder älter. Die Suites laufen auf 16 bis 19, dieser Bereich ist also getestet; alles
  darunter ist ungeprüft statt verboten.
