---
title: Kompatibilität und Pflege
description: Welche Versionen festgelegt und getestet sind, unter welcher Annahme dieses Paket gepflegt wird und wie ein chord-Release portiert wird.
sidebar:
  order: 8
---

## Kompatibilität

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| ab 0.6.x | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (alle in CI getestet) | ≥ 22.19 |

Jeder Pull Request fährt die Suites gegen Postgres 16, 17, 18 und 19 (`postgres:<major>-alpine`); die komplette
Pipeline, inklusive des Paket-Smoke-Tests, läuft auf 19.

pi-durables Peer-Abhängigkeit ist optional: der Root-Einstiegspunkt braucht nur chord. Der Subpath
`chord-postgres/pi-durable` braucht pi-durable und importiert `@earendil-works/pi-durable/storage/store`, das es in
1.12.0 gibt.

Die Node-Untergrenze ist `>= 22.19.0`, aus `engines` in `package.json`. Das Repository selbst entwickelt auf Node
26.15.1 (`.node-version`), das ist es, was die CI-Gates und die lokalen Suites verwenden.

## Die Annahme hinter der Pflege

chords SQL-Generator ist der stabile Teil des Pakets – `dist/store/sql.js` hat sich in 1.8.0 geändert (das unäre `+`
eines gebundenen Limits, das Zurücklesen einer gecachten Tabelle, die Arme einer seitenweisen Lesung), war in 1.9.1, 1.10.0, 1.11.0 und 1.12.0 wieder Byte für Byte gleich, und jeder Port hat
ihn erneut geprüft –, und chord ist jung (25 Releases in den ersten zwölf Wochen), deshalb legt dieses Paket die
Versionen fest, gegen die es getestet wurde, statt einen weiten Bereich zu behaupten. `~1.12.0` ist dieser getestete
Bereich, keine Vermutung darüber, was funktionieren könnte.

**Die Annahme, unter der dieses Paket gepflegt wird:** der SQL-Generator des Stores wird bei jedem chord-Release erneut
geprüft, und `docs/port-chord-<version>.md` hält fest, was sich geändert hat. Wenn ich das aufgebe, ist der Peer-Bereich
falsch – der Bereich und diese Gewohnheit sind also dasselbe Versprechen.

Die Prüfung ist ein Diff der SQL-erzeugenden Dateien von chord plus die Suites:

```bash
# 1. what changed in the SQL emitters
npm pack @earendil-works/chord@<version> --pack-destination /tmp
diff -u <old>/package/dist/store/sql.js <new>/package/dist/store/sql.js
diff -u <old>/package/dist/store/schema.js <new>/package/dist/store/schema.js

# 2. every construct still translates, and every suite still passes
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

Wenn ein Konstrukt sich verschoben hat, wirft der Übersetzer mit dem Statement im Fehler, das Konstrukt kommt in die
Dialekt-Referenz, und eine neue Port-Notiz hält es fest. pi-durable-Releases werden genauso geprüft (`Storage` war über
1.7.0 → 1.12.0 unverändert, während die Migration von `StoreStorage` in 1.8.0 ein `GLOB` bekam).

## Port-Notizen

Eine Notiz pro chord-Release: was sich bewegt hat, was es gekostet hat und was man verpasst hätte – damit der nächste
Port von Belegen ausgeht statt von einem frischen Diff.

- [Port zu chord 1.12.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.12.md) – der sechste Port:
  kein SQL und kein gespeichertes Schema geändert; in chords Store ist nur ein Kommentar anders, pi-durables Storage ist
  unverändert.
- [Port zu chord 1.11.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.11.md) – der fünfte Port:
  kein SQL geändert; die Schema-Version von chords Store steht mit einem leeren Eintrag jetzt auf 4, und geteilte
  Lesungen behalten von einem Fehler nur eine passive Kopie.
- [Port zu chord 1.10.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.10.md) – der vierte Port:
  wieder alle SQL-erzeugenden Dateien Byte für Byte gleich, pi-durables Storage unverändert; nur chords Build-Plugin hat sich bewegt.
- [Port zu chord 1.9.1](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.9.md) – der dritte Port:
  alle SQL-erzeugenden Dateien Byte für Byte gleich, pi-durables Storage unverändert; ein Versions-Bump und die Suite.
- [Port zu chord 1.8.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.8.md) – der zweite Port:
das unäre `+` eines gebundenen Limits, das Zurücklesen einer gecachten Tabelle (`json_each` + `json_extract`), die
Listen-CTE und Arme einer seitenweisen Lesung, pi-durables `GLOB`-Migration und die Randfälle, die die
Konstrukt-Tabelle jetzt nennt.
- [Port zu chord 1.7.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.7.md) – der erste Port: das
  Paket wurde gegen 1.7.0 geschrieben, die Notiz ist also eine Bestandsaufnahme der SQL-Oberfläche statt eines Deltas.
  Sie ergab, dass `store/sql.js` über 1.6.0 → 1.7.0 byte-identisch war und dass `store/read-plan.js` am stärksten
  gewachsen ist, die Datei, die man beobachten sollte.
- [Die Port-Vorlage](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-template.md) – die Checkliste,
  der ein Port folgt: die SQL-Erzeuger diffen, die Konstrukt-Tabelle erneut prüfen, die `SqliteDatabase`-Naht diffen,
  pi-durable diffen, die Gates und das Artefakt laufen lassen, den Peer-Bereich anheben.

Die `docs/dialect.md` im Repository ist die Quelle, aus der die Dialekt-Seite hier kopiert ist; beide bewegen sich mit
dem Code.

## Upstream

- [`@earendil-works/chord`](https://www.npmjs.com/package/@earendil-works/chord)
- [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
- [`pg`](https://www.npmjs.com/package/pg)

Der Store, sein SQL und `StoreStorage` sind von chord und pi-durable (MIT, © 2026 Earendil Inc.); dieses Paket hängt von
ihnen ab und liefert keinen ihrer Codes mit. Der Fail-closed-Latch, die Ablehnung eines neueren Schemas, der
Connection-Kill-Test und das Statement-Budget folgen
[gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres) und
[tri2820/pi-durable-postgres](https://github.com/tri2820/pi-durable-postgres) (MIT), die diese Probleme zuerst auf der
`Storage`-Ebene von pi-durable gelöst haben.
