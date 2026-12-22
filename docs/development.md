# Local development

[AGENTS.md](https://github.com/woostack-labs/pi-model-chain/blob/main/AGENTS.md) has the commands to run and check the project, and the pull request rules. This page covers what the commands don't tell you.

- There is no build step. Node runs the TypeScript directly, for the tests and in Pi.
- Tests use scripted providers and temporary directories. They never call a live model or touch your Pi settings.
- `test/coexistence.test.ts` runs this extension together with the real pi-subagents, a pinned development dependency. Review its result when that version changes. To test a local checkout with its dependencies installed, run `PI_SUBAGENTS_CHECKOUT=/absolute/path/to/pi-subagents npm run test:coexistence`.
- `npm run test:package` packs the extension, installs it in a temporary directory, checks the file list and the README links, and loads it in the pinned Pi. To test a package you already have, add `-- path/to/package.tgz`.
- A file added to the package must match the list in `scripts/test-package.config.mjs`.
- Never add a runtime dependency on pi-subagents.
