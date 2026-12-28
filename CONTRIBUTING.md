# Contributing to chord-postgres

Thanks for taking a look. This is a small package with one hard rule: it may fail, but it must never guess. If you find
a statement it refuses that it should translate, that is a bug worth reporting, and
[`docs/dialect.md`](docs/dialect.md) is where the fix starts.

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Found a security problem? **Do not open an
issue** — read [SECURITY.md](SECURITY.md).

## Scope of a change

One logical change per pull request. A bug fix does not come with a refactor of the adjacent code, and formatting churn
does not ride along with a behavioural change. If you find a problem you were not asked to fix, report it in an issue
instead of expanding the pull request.

## Setting up

Requirements are pinned: Node.js `26.15.1` (`.node-version`) and pnpm `12.30.1` (the `packageManager` field). Node ships
Corepack, so:

```bash
corepack enable
pnpm install      # installs dependencies and the git hooks
```

`pnpm install` runs the `prepare` script, which installs the Husky hooks — commit messages are linted locally from then
on.

The Postgres-backed suites need a server. Point `DATABASE_URL` at a disposable database:

```bash
docker run -d --name chord-postgres-test -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=chord_test -p 55501:5432 postgres:18-alpine
export DATABASE_URL=postgres://test:test@127.0.0.1:55501/chord_test
```

Every test file creates its own schema (`c_<random>`) and drops it again, so the database can be shared with anything
else on the server. Nothing outside those schemas is touched. Without `DATABASE_URL` the suites fall back to the same
local convention (`127.0.0.1:55501`), so a container started as above is enough.

## Checks

Every pull request must pass the same gates CI runs (`.github/workflows/gates.yml`, required check `gates`):

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

and, because the published artefact is what users install:

```bash
DATABASE_URL=… pnpm smoke    # npm pack, install the tarball in an empty project, commit one entry
pnpm test:docker             # after a change to the connection or the owner lock; needs Docker, takes over a minute
```

Formatting is not a gate: there is no formatter configured, and this repository deliberately does not add one without an
explicit decision.

## Branch model

Trunk-based development: `main` is the only long-lived branch.

```text
feat/short-lived-topic ──squash──► main ──► release PR ──► tag vX.Y.Z ──► npm
```

1. Branch from `main` with a short-lived, prefixed name: `feat/…`, `fix/…`, `docs/…`, `chore/…`, `refactor/…`.
2. Open a pull request. `main` requires the `gates` check, and `commits` must be green too.
3. Merge with **squash**. The pull request title becomes the single commit on `main`, which is why it must be a valid
   Conventional Commit. Delete the branch.
4. `main` must always be releasable. Do not merge knowingly broken code.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/), always:

```text
<type>(<scope>): <subject>

[optional body]

[optional footer]
```

- Subject in the imperative mood, lowercase, no trailing period, ≤ 100 characters for the whole header.
- Scope is the concern: `dialect`, `database`, `pi-durable`, `store`, `docs`, `deps`, `ci`, `repo`.
- A breaking change gets `!` before the colon (`feat(dialect)!: …`) or a `BREAKING CHANGE:` footer. Before `1.0.0` it
  bumps the minor version.

| Type | Use for |
| --- | --- |
| `feat` | a new user-visible capability |
| `fix` | a bug fix |
| `perf` | a change that only improves speed or memory |
| `refactor` | restructuring without behaviour change |
| `docs` | documentation only |
| `test` | tests only |
| `build` | build tooling or TypeScript project config |
| `ci` | workflows, release automation |
| `chore` | maintenance, dependencies, housekeeping |
| `revert` | reverting an earlier commit |

Commitlint enforces this on every local commit (`commitlint.config.mjs`), and CI enforces the pull request title, because
squash merging makes that title the commit.

## The dialect layer

`src/dialect.ts` is the package's risky part, and it has its own rules (see [`docs/dialect.md`](docs/dialect.md)):

1. Add the rule with the statement shape it matches.
2. Add its entry to `CONSTRUCTS` — a test asserts the list is documented, and `docs/dialect.md` mirrors it.
3. Add a case to `src/dialect.test.ts` that would fail if the rule misfired, not just one that runs it.
4. Add anything the store now generates to `test/store.test.ts` or `test/conformance.test.ts`, whichever reaches it.

**Never** make the translator guess. A construct it does not recognise must throw; a wrong translation writes the wrong
row and nothing notices.

## A new chord or pi-durable release

The package pins the versions it was tested against, so a release is a deliberate act. `docs/port-chord-template.md` has the
checklist: diff chord's SQL-emitting files, re-check the construct table, diff the `SqliteDatabase` seam and pi-durable's
`Storage` interface, run the gates and the smoke test, then record the result in a new `docs/port-chord-<version>.md`.

## Pull requests

- Fill in [the template](.github/PULL_REQUEST_TEMPLATE.md): what changed, why, and how it was verified. "It should work"
  is not verification.
- Update documentation in the same change. A new option or export means `site/docs` and `site/de/docs`, a new
  construct `docs/dialect.md` too.
- Never commit secrets or connection strings. `.env`, `.env.*` are ignored.
- Keep `pnpm-lock.yaml` generated. Add dependencies with `pnpm add`, never by hand-editing manifests.

## Releases

Versioning is [Semantic Versioning](https://semver.org/). Releases are automated with
[release-please](https://github.com/googleapis/release-please) (`.github/workflows/release.yml`,
`release-please-config.json`):

1. Merge correctly-typed commits into `main`.
2. release-please keeps an open pull request titled `chore(main): release X.Y.Z` containing the version bump and the
   updated `CHANGELOG.md`.
3. Merge that pull request. release-please tags the commit `vX.Y.Z` and creates the GitHub Release, and the same workflow
   publishes to npm with provenance through npm's Trusted Publishing (OIDC). There is no npm token: the npm package's
   trusted publisher names this repository and `release.yml`.
4. If a publish fails after the tag exists, run the `release` workflow by hand (Actions → release → Run workflow) with the
   tag, e.g. `v0.1.1`. It publishes that tag and changes nothing else.

Nobody bumps a version or writes a changelog by hand. A commit that is not a Conventional Commit never reaches the
changelog and never triggers a version bump.

## License

By contributing you agree that your contribution is licensed under the MIT license — see [LICENSE](LICENSE). Copyright
2026 Luke Hohlin (tctcl).
