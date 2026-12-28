# AGENTS.md

Instructions for anyone — human or AI agent — working in this repository.

This file describes how the codebase is expected to be built, not what has been built. Treat it as the constraint set
new code must satisfy from day one.

## The project

`chord-postgres` is a PostgreSQL backend for [chord](https://www.npmjs.com/package/@earendil-works/chord)'s store, and
therefore for [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable). chord's store runs on a
`SqliteDatabase` — five async SQL methods plus `transaction` and `close` — which is how its Cloudflare Durable Object
backend plugs in too. This package supplies that interface over node-postgres, so chord apps and pi-durable run on
Postgres.

It is MIT licensed, intended to be developed in public, and published to npm as `chord-postgres`.

**Current state:** written against chord 1.12.0 and pi-durable 1.12.0 (0.5.x was 1.11.0, 0.4.x was 1.10.0, 0.3.x was 1.9.1, 0.2.x was 1.8.0, 0.1.x was 1.7.0). The public API is small
and intended to stay that way; the dialect layer is expected to grow with chord.

## Non-negotiables

1. **Never commit secrets.** `.env*` files, API keys, tokens and connection strings stay out of Git.
2. **Never hand-edit `pnpm-lock.yaml`.** Add or remove dependencies with `pnpm`.
3. **Never weaken `strict`.** No `as any`, no `@ts-ignore`, no `@ts-expect-error` without a comment explaining the
   upstream bug that forces it. No `// oxlint-disable` without the same.
4. **No new dependency for something the standard library or an installed dependency already does.** `pg` and the two
   peers are the whole graph; a helper function is cheaper than a new package.
5. **The dialect layer never guesses.** A construct `src/dialect.ts` does not recognise must throw
   `UnsupportedSqlError`. A wrong translation writes the wrong row and nothing notices; a refusal fails a test.
6. **`pnpm typecheck && pnpm lint && pnpm test && pnpm build` must pass before any commit** (plus `pnpm smoke` when the
   artefact changed). `.github/workflows/gates.yml` runs the same commands as the required `gates` check.

## Repository map

```text
src/index.ts          public entry: postgresDatabase, postgresBackend, openPostgresStore
src/pi-durable.ts     subpath entry: postgresStorage (the Storage, and its delegating wrapper)
src/database.ts       the SqliteDatabase implementation: ownership, transactions, fail-closed, type parsers
src/dialect.ts        the SQL translation layer, its construct table, and the loud failure
src/catalog.ts        pg_catalog introspection (primary key, column kinds), cached
src/queue.ts          the serial queue chord's contract requires
src/errors.ts         ConnectionLostError, StoreInUseError, ClosedError, SchemaTooNewError
test/                 Postgres-backed suites (conformance, store surface, fail-closed, budget, ownership)
src/*.test.ts         unit tests colocated with the code they cover
docs/dialect.md       the construct table, the refusals, and the two non-textual differences
docs/port-chord-*.md  one note per chord release: what moved and what it cost
examples/pi-durable/  a runnable chat on Docker Postgres; the smoke test runs it too
scripts/              package-smoke.mjs: pack, install, commit one entry through pi-durable, run the example
site/                 the tctcl.dev pages: project.json, index.md, docs/** (not published to npm)
```

The pages on tctcl.dev come from `site/`; contract:
<https://github.com/Tctcl/tctcl.de/blob/main/docs/project-contract.md>. They render on the site and are never part of the
npm package: `package.json`'s `files` list does not include `site/`, keep it that way.

Runtime: Node `26.15.1` (`.node-version`), pnpm `12.30.1` (`packageManager`). Both pinned; do not bump one without the
other.

## Commands

```bash
pnpm install                       # after any package.json change
pnpm typecheck                     # tsc over src and the tests, no emit
pnpm lint                          # oxlint
pnpm test                          # unit + Postgres suites (vitest)
pnpm build                         # tsc to dist, with .d.ts
DATABASE_URL=… pnpm smoke          # pack, install the tarball, commit one entry
pnpm test:docker                   # vanished host, PgBouncer; starts its own containers, takes over a minute
pnpm test:watch                    # never exits; never run it in CI
```

The Postgres suites use `DATABASE_URL`, falling back to `postgres://test:test@127.0.0.1:55501/chord_test`, the disposable
container CONTRIBUTING.md starts (`docker start chord-postgres-test` brings it back). Every test file creates its own schema (`c_<random>`) and drops it; nothing outside those schemas is touched, ever.

## TypeScript style

- ESM only. `"type": "module"`, `verbatimModuleSyntax` is on: `import type { Foo } from '…'` for type-only imports.
- Import builtins with the Node protocol: `node:fs`, `node:path`.
- `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are enabled. Write code that survives them.
- No non-null assertions (`!`) to silence the compiler. Narrow properly.
- Prefer `unknown` over `any` at boundaries, then validate and narrow.
- One concept per file, kebab-case names, named exports only.

## Code philosophy

- **Smallest change that solves the problem.** Do not refactor adjacent code while fixing a bug, and do not add
  abstractions in anticipation of needs that do not exist yet.
- **Explicit over clever.** Readable failure beats clever success.
- **Fail loudly at the edges, trust inside.** Validate options once, at the door (`resolve()` in `src/database.ts`).
- **Errors are part of the API.** Every exported error is documented in `site/docs/api.md` and its own doc comment.
- **Comments explain why.** `// Postgres aborts the transaction on any error; SQLite does not` is useful. `// increment`
  is noise.
- **Docs move with code.** A new option or export means `site/docs` and `site/de/docs` in the same change, a new construct
  `docs/dialect.md` too. The README keeps to the quick start, the limits and the options; internals go into the docs.

## The dialect layer's rules

1. A rule matches a statement **shape** chord is known to emit, on tokens — never a regular expression over the text.
2. Quoted identifiers and string literals are opaque: no rule looks inside one.
3. Every rule costs no extra statement and no extra round trip. The budget lives in `test/statement-budget.test.ts`.
4. Every rule is in `CONSTRUCTS` (a test asserts it), in `docs/dialect.md`, and has a case that would fail if it
   misfired.
5. Anything left over that is SQLite-specific fails `assertNoResidue()`.

## Testing

- Colocate unit tests next to the code (`src/*.test.ts`); Postgres-backed suites live in `test/`, because they share one
  database and run in one file at a time.
- Globals are off. Import `describe`, `it`, `expect` from `vitest`.
- Exercise a real Postgres. There are no mocks of `pg` anywhere, and there should not be: the whole package is about what
  that driver and server actually do.
- A failure-injection test must inject the real failure (`pg_terminate_backend`), not a simulated one.
- No coverage provider is installed. Do not claim coverage numbers.

## Git and commits

- Conventional Commits: `feat(dialect): translate scalar min`, `fix(database): latch on a pool error`,
  `docs: describe the writer lock`. Scope is the concern, not the file.
- One logical change per commit. Formatting churn does not ride along with a behavioural change.
- Never commit build output (`dist/`), `node_modules/` or `*.tsbuildinfo`; they are ignored — keep them ignored.
- Do not rewrite published history or force-push shared branches.
- Never bump a version or hand-write a changelog entry: release-please derives both from the commits.

## Keeping it up to date

This package is maintained on its own: it follows chord and pi-durable, not any one app that uses it. A session that has
no other task starts here.

**See what is due**

```bash
git switch main && git pull --ff-only
gh issue list && gh pr list                                  # an open `upstream` issue means a port is due
gh run list -L 5                                             # gates, release and upstream-watch should be green
curl -s https://registry.npmjs.org/@earendil-works/chord/latest | grep -o '"version":"[^"]*"'
```

`npm` refuses to run inside this checkout (`devEngines` names pnpm), hence `curl`. `upstream-watch.yml` makes the same
comparison daily and opens the issue; Renovate opens the pull request that moves the versions.

**Port a chord or pi-durable release**

1. Follow `docs/port-chord-template.md` and record the result in `docs/port-chord-<version>.md`. Do this even when nothing
   seems to have changed: a green suite does not show that chord emits no new SQL.
2. Move the versions together: both peers and both devDependencies in `package.json`, the exclusions in
   `pnpm-workspace.yaml`, and the three versions in `examples/pi-durable/package.json`, which
   `scripts/package-smoke.mjs` installs too.
3. Move the prose. `git grep -nF '<old version>' -- . ':!CHANGELOG.md' ':!pnpm-lock.yaml' ':!docs/port-*'` lists it: this
   file, the README, and `site/` in English **and** German. Add a row to each compatibility table in `site/`; keep the
   old rows. The README's table shows the current release only.
4. A new peer range is breaking for users. Title the pull request `feat(deps)!: support chord and pi-durable <x.y>` and
   end the squash commit with a `BREAKING CHANGE:` footer, which bumps the minor version before 1.0.0.
5. Say so in that footer when the new release changes the stored schema so that the old one refuses the database.

**Other updates.** Renovate groups the npm updates and Dependabot the GitHub Actions; both need green `gates`. Node and
pnpm move by hand and together: `.node-version`, `devEngines` and `packageManager` in `package.json`, this file and
CONTRIBUTING.md.

**Release.** release-please keeps the release pull request open. Merging it publishes to npm, which cannot be undone, so
only the owner decides that. If it is behind `main`, `gh pr update-branch <number>` brings it up to date. Afterwards check
that the `release` run is green and npm serves the version; the tarball can answer 404 for a few minutes.

## Working with AI agents

- Read the file before editing it. Do not guess at contents.
- Say what changed and what you verified. "It should work" is not verification.
- Report problems you find but were not asked to fix, then stop. Do not expand scope.
- Ask before adding a dependency, a test framework, or a linter/formatter.
- Never commit, push or publish without being asked.

## License and contributions

MIT (see `LICENSE`). Copyright 2026 Luke Hohlin (tctcl). By contributing, you agree your contribution is licensed under
the same terms. Borrowed ideas are credited in the README's "Credits".
