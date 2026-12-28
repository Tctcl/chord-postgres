# chord-postgres

**Postgres storage for [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) and
[chord](https://www.npmjs.com/package/@earendil-works/chord).** Your agents' conversations, tasks and state live in the
Postgres you already run, back up and monitor, and you do not have to write a storage adapter.

[Documentation](https://tctcl.dev/chord-postgres) ·
[Getting started](https://tctcl.dev/chord-postgres/getting-started) ·
[Example](examples/pi-durable) ·
[Changelog](CHANGELOG.md)

- One call for pi-durable. It passes pi-durable's own storage conformance suite.
- Tested on Postgres 16, 17, 18 and 19 for every change.
- Each new chord and pi-durable minor version gets its own tested release.
- It would rather stop than store something wrong: SQL it does not know, a second writer and a lost connection are clear
  errors.

## Quick start

```bash
npm install chord-postgres @earendil-works/chord @earendil-works/pi-durable
```

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { Harness } from '@earendil-works/pi-durable'
import { postgresStorage } from 'chord-postgres/pi-durable'

const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'my-app' }, context)
const harness = await Harness.open(storage, { registry, models }, context)
harness.resume()
```

That is the whole setup. `registry` and `models` are the ones you give pi-durable anyway. The tables are created on the
first start, in a Postgres schema of their own (`chord`), and `harness.close(context)` closes the connection too.

To see it run first, with Docker and without an API key:

```bash
git clone https://github.com/Tctcl/chord-postgres.git
cd chord-postgres/examples/pi-durable
npm install && npm run db
npm start "Hello!"
```

### chord without pi-durable

```ts
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { openPostgresStore } from 'chord-postgres'

const store = await openPostgresStore({ connection: process.env.DATABASE_URL }, context)
```

You get chord's declared tables, documents, outbox and `export`/`import` on Postgres. Only chord is needed for this;
pi-durable is an optional peer.

## Before you use it in production

- **One process writes to a store at a time.** A second one gets `StoreInUseError`. Several agents in one process are
  fine, and so is a second process that opens with `readOnly: true`. This package does not make pi-durable multi-writer.
- **Deploys must stop the old process before the new one can open the store.** Give the new one a `waitForOwnerMs`, and
  use a "recreate" strategy instead of a rolling one.
- **A lost connection is final for that store.** Close it and open it again; nothing committed is lost. The
  [recovery recipe](https://tctcl.dev/chord-postgres/recovery) has the code.
- **Connect directly or through a session pooler.** PgBouncer in transaction mode and Neon's `-pooler` host cannot be
  used.
- **It is new.** The package is pre-1.0, and a minor version can contain breaking changes. They are listed in the
  changelog.

Everything else it does not do is on [Limitations](https://tctcl.dev/chord-postgres/limitations).

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `connection` | — | A `postgres://…` connection string. Pass this or `pool`. |
| `pool` | — | A node-postgres `Pool` you already have. The store takes one connection from it until `close`. |
| `owner` | — | `postgresStorage` only: the name pi-durable's tables live under, up to 38 characters. |
| `schema` | `"chord"` | The Postgres schema for the tables. Created when missing; otherwise the role needs `USAGE` and `CREATE` on it. |
| `waitForOwnerMs` | `0` | How long to wait for another process to let go of the store. |
| `readOnly` | `false` | Look at a store that another process owns. |
| `onConnectionLost` | — | Called once when the connection is lost. |
| `statementTimeoutMs` | `30000` | Postgres' `statement_timeout`; `0` turns it off. |
| `connectionTimeoutMs` | `10000` | How long connecting may take, with `connection`; `0` waits forever. |

Details are on [Options](https://tctcl.dev/chord-postgres/options), and every export and error is on
[API](https://tctcl.dev/chord-postgres/api).

## Compatibility

| chord and pi-durable | Postgres | Node |
| --- | --- | --- |
| `~1.12.0` | 16 … 19 | ≥ 22.19 |

The range is narrow on purpose. This package translates the SQL that chord generates, so each chord minor version is
checked and tested before it is allowed. A daily job reports new chord releases. Releases for older chord versions are listed under
[Compatibility and maintenance](https://tctcl.dev/chord-postgres/compatibility-and-maintenance).

## How it works

chord's store talks to a small SQLite interface: five SQL methods, `transaction` and `close`. This package implements that
interface on [node-postgres](https://node-postgres.com) and translates each statement chord generates into Postgres SQL.
pi-durable's own `StoreStorage` runs on top, unchanged.

- [How it works](https://tctcl.dev/chord-postgres/how-it-works): ownership, transactions, what a commit costs
- [The SQL dialect layer](https://tctcl.dev/chord-postgres/dialect): every construct it translates, and every one it
  refuses

## Contributing

Bug reports and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems
privately, as described in [SECURITY.md](SECURITY.md).

## Credits

chord, its SQL and `StoreStorage` are by Earendil Inc. (MIT). This package depends on them and ships none of their code.
The fail-closed connection, the owner lock, the refusal of newer schemas and the statement budget follow ideas from
[gscode1/pi-durable-postgres](https://github.com/gscode1/pi-durable-postgres) and
[tri2820/pi-durable-postgres](https://github.com/tri2820/pi-durable-postgres) (MIT), which solved these problems first.

This is an independent project and is not affiliated with Earendil.

## License

MIT. See [LICENSE](LICENSE).
