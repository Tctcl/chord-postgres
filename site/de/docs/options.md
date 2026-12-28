---
title: Optionen
description: Die Optionen für Verbindung, Besitz und Timeouts, die jeder Einstiegspunkt nimmt, plus der owner von pi-durable.
sidebar:
  order: 3
---

Jeder Einstiegspunkt nimmt dieselben Datenbank-Optionen. `postgresStorage` fügt `owner` hinzu; `openPostgresStore` fügt
`outbox` hinzu.

## Datenbank-Optionen

| Option | Vorgabe | Was sie macht |
| --- | --- | --- |
| `connection` | — | Ein `postgres://…`-Verbindungsstring. Genau eine von `connection` und `pool` ist erforderlich. |
| `pool` | — | Ein vorhandener node-postgres-`Pool`. Der Adapter nimmt daraus eine Verbindung und behält sie bis `close`, der Pool braucht also Platz für eine mehr. |
| `schema` | `"chord"` | Das Postgres-Schema, in dem der Store liegt. Wird angelegt, wenn es fehlt; ein bestehendes braucht `USAGE` und `CREATE` für die Rolle. Ein einfacher Identifier (`[A-Za-z_][A-Za-z0-9_$]*`). |
| `waitForOwnerMs` | `0` | Wie lange auf einen anderen Store gewartet wird, der das Schema noch hält, bevor `StoreInUseError` kommt. `0` lehnt sofort ab. |
| `readOnly` | `false` | Öffnet den Store zum Ansehen neben seinem Besitzer: nimmt keinen Besitz, und Postgres lehnt jeden Schreibzugriff ab. Der Store muss existieren. |
| `onConnectionLost` | — | Wird einmal mit dem `ConnectionLostError` aufgerufen, wenn die Verbindung verloren geht, auch wenn gerade nichts läuft. |
| `connectionTimeoutMs` | `10000` | Wie lange der Verbindungsaufbau dauern darf, mit `connection`; `0` wartet ewig. Ein Pool bringt seine eigene Einstellung mit. |
| `statementTimeoutMs` | `30000` | Das `statement_timeout` von Postgres für die Statements dieses Adapters; `0` schaltet es ab. Ein hängender Commit soll den Store scheitern lassen, nicht hängen. |

Die Prüfung passiert einmal, an der Tür, bevor eine Verbindung genommen wird:

- weder `connection` noch `pool` → `TypeError`
- beide → `TypeError`
- ein `schema`, das kein einfacher Identifier ist → `TypeError`, mit dem Wert in der Meldung
- `statementTimeoutMs`, `waitForOwnerMs` oder `connectionTimeoutMs` unter 0 oder keine ganze Zahl → `RangeError`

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

## Datenbank-Berechtigungen

Der Adapter legt chords Tabellen, die View `sqlite_master` und seine eigene Tabelle `chord_postgres_adapter` im Schema
an. Eine Rolle, die nur in einem bestehenden Schema arbeiten darf, braucht kein `CREATE` auf der Datenbank. Ein Admin
kann das Schema anlegen und der Rolle die nötigen Rechte geben:

```sql
CREATE SCHEMA chord;
GRANT USAGE, CREATE ON SCHEMA chord TO my_app;
```

Oder mache die Rolle zur Eigentümerin des Schemas:

```sql
CREATE SCHEMA chord AUTHORIZATION my_app;
```

`USAGE` und `CREATE` auf dem Schema reichen: Die Rolle besitzt die Objekte, die sie anlegt. Die Tabellen und die View
gehören der Rolle, die den Store zuerst geöffnet hat; ein Store, den eine Rolle angelegt hat, lässt sich also nicht
einfach von einer anderen öffnen: Die andere Rolle bekommt einen Postgres-Berechtigungsfehler, bis ein Admin den
Eigentümer der Tabellen und der View ändert. Fehlt das Schema und darf die Rolle keines anlegen, scheitert das Öffnen
mit einem Fehler, der sagt, dass du es anlegen und der Rolle `USAGE` und `CREATE` darauf geben sollst; der
Postgres-Fehler bleibt als `cause` erhalten. Das Standardschema ist `chord`; nimm stattdessen den Namen aus deiner
Option `schema`.

## Session-Einstellungen

Der Adapter richtet seine eine Verbindung beim Öffnen ein:

```sql
SET search_path TO "<schema>";
SET statement_timeout = <statementTimeoutMs>;
SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3;
SET tcp_user_timeout = 60000;
SET idle_session_timeout = 0;
SET default_transaction_read_only = on;  -- only with readOnly
```

`search_path` ist das, was chords unqualifizierte Tabellennamen im Schema des Adapters landen lässt. Mit den TCP-Timeouts
merkt der Server nach höchstens etwa anderthalb Minuten, dass der Host des Besitzers weg ist, und `idle_session_timeout` verhindert, dass
ein serverweites Limit einen ruhigen Store beendet.

Eine Verbindung aus deinem `pool` wird bei `close` zerstört statt zurückgegeben, deine eigenen Queries bekommen davon
also nichts ab.

## TLS

TLS folgt node-postgres: setz `sslmode` in den Verbindungsstring, oder konfiguriere `ssl` auf einem `Pool` und übergib
den, wenn du eine eigene Zertifizierungsstelle brauchst.

## Skalierung

- Ein Store pro Schema, und ein Besitzer pro Store. Mehrere Agents laufen in einem Store, wenn du mehrere Storages darauf
  öffnest, oder jeder bekommt sein eigenes Schema: Schemas beeinflussen sich nicht.
- Ein Store nutzt eine Verbindung und führt ein Statement nach dem anderen aus, plane also eine Postgres-Verbindung pro
  offenem Store ein.
- Das voreingestellte Schema ist `chord`, nicht `public`, ein Store teilt sich also nie einen Namensraum mit den Tabellen
  einer Anwendung.
