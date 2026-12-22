# Releases

How maintainers release `@howarewoo/pi-model-chain`, and how to recover from a bad release.

Pushing a `vX.Y.Z` tag publishes to npm and creates the GitHub release, through [`release.yml`](https://github.com/woostack-labs/pi-model-chain/blob/main/.github/workflows/release.yml). Merging to `main` publishes nothing.

**Before the next release (owner):** the repository moved to `woostack-labs`, and three settings need checking.

- On npm, under the package's **Settings → Trusted publishing**, the GitHub Actions publisher must be organization `woostack-labs`, repository `pi-model-chain`, workflow `release.yml`, environment `npm`.
- On GitHub, the ruleset for `v*` tags must list the owner under **Bypass list**. Without that, nobody can push a release tag.
- On GitHub, the branch protection for `main` must require `check (22.19.0)`. It requires only `check (24)` today.

## Release

1. Pick the next stable version. Prereleases are not supported. On a new branch from the latest `main`, set the version and list what was merged since the last release:

   ```sh
   npm version X.Y.Z --no-git-tag-version
   gh api repos/woostack-labs/pi-model-chain/releases/generate-notes -f tag_name=vX.Y.Z -f target_commitish=main -f previous_tag_name=vPREVIOUS --jq .body
   ```

2. Add a `## [X.Y.Z]` section to `CHANGELOG.md` by hand, including anything under `## [Unreleased]`. Say what changed for users, which Pi versions work and any steps to take. Don't list commits or pull requests: GitHub adds that list to the release page. Leave older sections alone.
3. Run `npm ci --ignore-scripts`, `npm run check`, `npm run release:check` and `npm run test:package`. Open a pull request titled `chore: release X.Y.Z` and merge it.
4. Tag the merged commit and push the tag. Never move or reuse a release tag.

   ```sh
   git tag vX.Y.Z <merged-commit>
   git push origin vX.Y.Z
   ```

5. The workflow tests and packs the release, then waits. Check the tag and commit, then approve the `npm` environment. This is the last stop before npm.
6. Check `npm view @howarewoo/pi-model-chain@X.Y.Z dist`, the provenance on the npm page and the GitHub release. Install it in a clean Pi and run `/chain-status` before announcing it.

## Protections to keep

These live in GitHub and npm settings, not in this repository:

- The `npm` environment needs the owner's approval and accepts only `v*` tags. GitHub creates a missing environment without any protection.
- Only the owner can create, move or delete `v*` tags.
- `main` takes changes only through pull requests, and requires `check (22.19.0)` and `check (24)`. The release workflow tests only Node 24.
- Publishing uses npm trusted publishing. Don't add an npm token: the publish script refuses to run with one.
- Don't create a new repository at `howarewoo/pi-model-chain`. Links in published versions rely on GitHub's redirect from it.

## When something goes wrong

- **Before npm has the version:** fix the setting and rerun the workflow on the same tag. If the code needs a fix, release a new version.
- **npm has it, but the GitHub release failed:** rerun the failed jobs. The publish step is skipped only if npm holds exactly the same bytes.
- **The run's files expired (after seven days):** run the workflow again on the same tag.
- **npm holds different bytes for this version:** release a new version. Never work around the check.
- **The published version is bad:** release a fixed version and, if needed, mark the bad one with `npm deprecate`. Don't unpublish. Users can go back by [installing an earlier version](installation.md#updates-and-rollback); that doesn't undo changes to their settings or sessions.
