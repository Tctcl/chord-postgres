---
title: Compatibility and maintenance
description: What versions are pinned and tested, the assumption this package is maintained on, and how a chord release is ported.
sidebar:
  order: 7
---

## Compatibility

| `chord-postgres` | `@earendil-works/chord` | `@earendil-works/pi-durable` | Postgres | Node |
| --- | --- | --- | --- | --- |
| 0.6.x and later | `~1.12.0` | `~1.12.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.5.x | `~1.11.0` | `~1.11.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.4.x | `~1.10.0` | `~1.10.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.3.x | `~1.9.0` | `~1.9.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.2.x | `~1.8.0` | `~1.8.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |
| 0.1.x | `~1.7.0` | `~1.7.0` (optional) | 16 … 19 (all tested in CI) | ≥ 22.19 |

Every pull request runs the suites against Postgres 16, 17, 18 and 19 (`postgres:<major>-alpine`); the full pipeline,
including the package smoke test, runs on 19.

pi-durable's peer dependency is optional: the root entry needs only chord. The subpath `chord-postgres/pi-durable` needs
pi-durable, and it imports `@earendil-works/pi-durable/storage/store`, which exists in 1.12.0.

The Node floor is `>= 22.19.0`, from `package.json`'s `engines`. The repository itself develops on Node 26.15.1
(`.node-version`), which is what the CI gates and the local suites use.

## The maintenance assumption

chord's SQL generator is the stable part of the package — `dist/store/sql.js` changed in 1.8.0 (a bound limit's unary
plus, a cached table's read-back, a paged read's arms) and was byte-identical again in 1.9.1, 1.10.0, 1.11.0 and 1.12.0, and each port re-verified it — and chord is young (25 releases in
its first twelve weeks), so this package pins the versions it was tested against rather than claiming a wide range.
`~1.12.0` is that tested range, not a guess at what might work.

**The assumption this package is maintained on:** the store's SQL generator is re-verified on every chord release, and
`docs/port-chord-<version>.md` records what changed. If I stop doing that, the peer range is wrong — so the range and
that habit are the same promise.

The check is a diff of chord's SQL-emitting files plus the suite:

```bash
# 1. what changed in the SQL emitters
npm pack @earendil-works/chord@<version> --pack-destination /tmp
diff -u <old>/package/dist/store/sql.js <new>/package/dist/store/sql.js
diff -u <old>/package/dist/store/schema.js <new>/package/dist/store/schema.js

# 2. every construct still translates, and every suite still passes
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

If a construct moved, the translator throws with the statement in the error, the construct goes into the dialect
reference, and a new port note records it. pi-durable releases are checked the same way (`Storage` was unchanged across
1.7.0 → 1.12.0, while `StoreStorage`'s migration grew a `GLOB` in 1.8.0).

## Port notes

One note per chord release: what moved, what it cost, and what would have been missed — so the next port starts from
evidence instead of a fresh diff.

- [Port to chord 1.12.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.12.md) — the sixth port:
  no SQL and no stored schema changed; in chord's store only a comment moved, and pi-durable's storage is unchanged.
- [Port to chord 1.11.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.11.md) — the fifth port:
  no SQL changed; chord's store schema version moved to 4 with an empty entry, and shared reads keep an inert copy of a
  failure.
- [Port to chord 1.10.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.10.md) — the fourth port:
  every SQL-emitting file byte-identical again, pi-durable's storage unchanged; only chord's build plugin moved.
- [Port to chord 1.9.1](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.9.md) — the third port:
  every SQL-emitting file byte-identical, pi-durable's storage unchanged; a version bump and the suite.
- [Port to chord 1.8.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.8.md) — the second port:
  a bound limit's unary `+`, a cached table's read-back (`json_each` + `json_extract`), a paged read's list CTE and arms,
  pi-durable's `GLOB` migration, and the boundary cases the construct table now names.
- [Port to chord 1.7.0](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-1.7.md) — the first port: the
  package was written against 1.7.0, so the note is an inventory of the SQL surface rather than a delta. It found that
  `store/sql.js` was byte-identical across 1.6.0 → 1.7.0 and that `store/read-plan.js` grew most, which is the file to
  watch.
- [The port template](https://github.com/Tctcl/chord-postgres/blob/main/docs/port-chord-template.md) — the checklist a
  port follows: diff the SQL emitters, re-check the construct table, diff the `SqliteDatabase` seam, diff pi-durable,
  run the gates and the artefact, bump the peer range.

The `docs/dialect.md` in the repository is the source the dialect page here is copied from; both move with the code.

## Upstream

- [`@earendil-works/chord`](https://www.npmjs.com/package/@earendil-works/chord)
- [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
- [`pg`](https://www.npmjs.com/package/pg)

The store, its SQL and `StoreStorage` are chord's and pi-durable's (MIT, © 2026 Earendil Inc.); this package depends on
them and ships none of their code. The fail-closed latch, the newer-schema refusal, the connection-kill test and the
statement budget follow [gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres) and
[tri2820/pi-durable-postgres](https://github.com/tri2820/pi-durable-postgres) (MIT), which solved these problems at the
pi-durable `Storage` layer first.
