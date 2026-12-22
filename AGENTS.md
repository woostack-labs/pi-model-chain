# Contributing

A Pi extension in TypeScript. `index.ts` is the entry point, `src/` holds the code and `docs/` the user guides.

## Run and check

```sh
npm ci --ignore-scripts
npx pi -ne -e ./index.ts    # start Pi with only this extension, using your own Pi settings
npm run check               # lint, formatting, types and tests
npm run test:package        # pack, install and load the package
npm run release:check       # version, lockfile and changelog agree
```

Run one test file with `node --test test/<name>.test.ts`. `npm run format` and `npm run lint:fix` fix what they can. CI runs all three checks. [docs/development.md](docs/development.md) explains the tests.

## Pull requests

- Title: `type(optional-scope)!: description`, for example `feat(chain): add chain status`. Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`, `style`.
- Describe what changes for users, and how to migrate, in the body.
- Mark a breaking change with `!`, and add a `BREAKING CHANGE:` note to the squash commit body when merging. Check the final squash title and body: the release notes are generated from them.
- Don't edit `CHANGELOG.md`, except in a [release](docs/releases.md) pull request. Never rewrite older entries.
- Say each thing once in the docs, and keep contributor pages under 4 KB.
