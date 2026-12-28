# Changelog

## [0.7.0](https://github.com/Tctcl/chord-postgres/compare/v0.6.0...v0.7.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **database:** a second store on a schema that is already open is refused with StoreInUseError. The poolSize option is gone; a store uses one connection. PgBouncer in transaction mode is not supported. Stop processes on 0.6 or older before starting this version: they do not know the new lock and are not refused.

### Features

* add a runnable example and a recovery recipe ([#28](https://github.com/Tctcl/chord-postgres/issues/28)) ([6f6b9c0](https://github.com/Tctcl/chord-postgres/commit/6f6b9c094b8f6d5b4f6d987bcfe622d53b09ed5f))
* **database:** refuse a second store on the same schema ([#27](https://github.com/Tctcl/chord-postgres/issues/27)) ([c3c019f](https://github.com/Tctcl/chord-postgres/commit/c3c019f202ba089a760ae388912e77afbe7e08da))


### Bug Fixes

* **database:** open an existing schema without CREATE on the database ([#31](https://github.com/Tctcl/chord-postgres/issues/31)) ([d1cd083](https://github.com/Tctcl/chord-postgres/commit/d1cd0836001ada685599fa42829f03b0864fe301))
* **database:** survive losing a connection that is in use ([#26](https://github.com/Tctcl/chord-postgres/issues/26)) ([8fa6eaa](https://github.com/Tctcl/chord-postgres/commit/8fa6eaa33fe393df5cc1ce768892753b8f1ca7e2))


### Documentation

* lead with what the package is for ([#29](https://github.com/Tctcl/chord-postgres/issues/29)) ([a345356](https://github.com/Tctcl/chord-postgres/commit/a345356966b714dc471a3ae6b6f22b5f2cb6aab1))

## [0.6.0](https://github.com/Tctcl/chord-postgres/compare/v0.5.0...v0.6.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* **deps:** the peer ranges are now ~1.12.0 for @earendil-works/chord and @earendil-works/pi-durable; 1.11.x needs chord-postgres 0.5.x.

### Features

* **deps:** support chord and pi-durable 1.12 ([#25](https://github.com/Tctcl/chord-postgres/issues/25)) ([09ae6c1](https://github.com/Tctcl/chord-postgres/commit/09ae6c121594bd837f28cae75480cc490f3b33cf))


### Documentation

* make the repository maintainable on its own ([#23](https://github.com/Tctcl/chord-postgres/issues/23)) ([2bb2702](https://github.com/Tctcl/chord-postgres/commit/2bb2702ac526f5dc0561d1355064bb1fd0f21f97))

## [0.5.0](https://github.com/Tctcl/chord-postgres/compare/v0.4.0...v0.5.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **deps:** the peer ranges are now ~1.11.0 for @earendil-works/chord and @earendil-works/pi-durable; 1.10.x needs chord-postgres 0.4.x.

### Features

* **deps:** support chord and pi-durable 1.11 ([#20](https://github.com/Tctcl/chord-postgres/issues/20)) ([c5a7eb9](https://github.com/Tctcl/chord-postgres/commit/c5a7eb9e8c2db6a17dab8593384b14337f79e51f))

## [0.4.0](https://github.com/Tctcl/chord-postgres/compare/v0.3.0...v0.4.0) (2026-12-13)


### ⚠ BREAKING CHANGES

* **deps:** the peer ranges are now ~1.10.0 for @earendil-works/chord and @earendil-works/pi-durable; 1.9.x needs chord-postgres 0.3.x.

### Features

* **deps:** support chord and pi-durable 1.10 ([#18](https://github.com/Tctcl/chord-postgres/issues/18)) ([c4c0a52](https://github.com/Tctcl/chord-postgres/commit/c4c0a52f8f80c643047b98089f4a3609a64631c3))

## [0.3.0](https://github.com/Tctcl/chord-postgres/compare/v0.2.0...v0.3.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **deps:** the peer range moves to ~1.9.0; chord and pi-durable 1.8 are no longer supported.

### Features

* **deps:** support chord and pi-durable 1.9 ([#14](https://github.com/Tctcl/chord-postgres/issues/14)) ([73feeed](https://github.com/Tctcl/chord-postgres/commit/73feeedc7c15b36ae9c582d69816eccabd1e97c6)), closes [#13](https://github.com/Tctcl/chord-postgres/issues/13)

## [0.2.0](https://github.com/Tctcl/chord-postgres/compare/v0.1.1...v0.2.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **deps:** the peer range moves to ~1.8.0, so upgrading chord-postgres requires chord and pi-durable 1.8; 1.7 is no longer in the tested range.

### Features

* **deps:** support chord and pi-durable 1.8 ([#11](https://github.com/Tctcl/chord-postgres/issues/11)) ([e04de95](https://github.com/Tctcl/chord-postgres/commit/e04de95e8c370f1acc5d5ba075b16ac06f866a79))

## [0.1.1](https://github.com/Tctcl/chord-postgres/compare/v0.1.0...v0.1.1) (2026-12-03)


### Bug Fixes

* **database:** scope the transaction guard to the callback's context ([#9](https://github.com/Tctcl/chord-postgres/issues/9)) ([ac1e8fb](https://github.com/Tctcl/chord-postgres/commit/ac1e8fb5af97e3c5183fe5d6ea961d99450259ee))
* run upstream-watch on the pinned node ([#4](https://github.com/Tctcl/chord-postgres/issues/4)) ([0db1939](https://github.com/Tctcl/chord-postgres/commit/0db193941b40c6aea99bb4cb804a2548bf5b6a90))


### Documentation

* add german versions of the tctcl.de pages ([#8](https://github.com/Tctcl/chord-postgres/issues/8)) ([1430078](https://github.com/Tctcl/chord-postgres/commit/14300789e3e57a7584e41482a980af5fb9fd5d87))
* add the tctcl.de pages in site/ ([#7](https://github.com/Tctcl/chord-postgres/issues/7)) ([8e5d40b](https://github.com/Tctcl/chord-postgres/commit/8e5d40b81444d09550a394b1b422ad1ca5a5d466))

## 0.1.0 (2026-11-29)


### Features

* scaffold chord-postgres with a Postgres adapter for chord's store ([f58679a](https://github.com/Tctcl/chord-postgres/commit/f58679ab4d6fc08b1fdf581c5b763a8081cc7bad))


### Documentation

* correct the dialect rules list and the Postgres versions tested ([7449c64](https://github.com/Tctcl/chord-postgres/commit/7449c64a626f1ccdd5bd76c16a3789b991790f05))
* document the API, the port template and the release path ([78c50b6](https://github.com/Tctcl/chord-postgres/commit/78c50b6ba36036f2af9930c03fdb7772aacd5903))

## Changelog

Every release's notes are generated from the commits by [release-please](https://github.com/googleapis/release-please)
(`.github/workflows/release.yml`). Do not edit this file by hand: a release pull request owns it.
