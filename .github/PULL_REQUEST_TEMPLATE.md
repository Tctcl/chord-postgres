# What changed

<!-- One paragraph. Link the issue it closes: "Closes #12". -->

## Why

<!-- The problem this solves. Skip if it is obvious from the title. -->

## How it was verified

<!--
"pnpm typecheck && pnpm lint && pnpm test && pnpm build" passing is the floor.
Add what you did beyond that: manual checks, the command you ran, the input you
tried. "It should work" is not verification. A change to src/dialect.ts needs the
new construct in docs/dialect.md in the same pull request.
-->

## Checklist

- [ ] The pull request title is a Conventional Commit (`feat(dialect): …`) — it becomes the commit on `main`
- [ ] `pnpm typecheck && pnpm lint && pnpm test && pnpm build` passes locally
- [ ] Documentation updated in the same change (`site/docs` and `site/de/docs`, `docs/dialect.md`) if a construct, option or export changed
- [ ] No secrets, credentials or connection strings are included
- [ ] The change is one logical change; unrelated refactors are left out or split off
