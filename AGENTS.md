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

- Give the pull request a Conventional Commit title, for example `feat(chain): add chain status`. The release notes list it as written. Mark a breaking change with `!`.
- Describe what changes for users, and how to migrate, in the body.
- Don't edit `CHANGELOG.md`, except in a [release](docs/releases.md) pull request. Never rewrite older entries.
- Say each thing once in the docs, and keep contributor pages under 4 KB.
