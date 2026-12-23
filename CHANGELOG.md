# Changelog

## [Unreleased]

## [0.3.0]

A chain on a backup model now goes back to its first model by itself, and a single model can
have a fallback without a chain. Your `model-chain.json`, settings and saved sessions keep
working. To update, install the new version, then restart Pi or run `/reload`.

### Breaking change: chains go back to step 1 by themselves

In 0.2.0, a chain that moved to a backup stayed there until you ran `/chain-reset`. Now, after
an hour on a backup, the next request goes to step 1 first:

- If step 1 answers, the chain stays on it.
- If step 1 has an outage or quota error, the backup answers the same message. This costs one
  failed call and none of the backup's retries, and happens at most once per message.
- If step 1 fails with an error that stops a chain, such as an expired login, the turn stops
  and the chain stays on the backup.

`probeIntervalMinutes` in `model-chain.json` sets the wait, in whole minutes, for all your
chains. The default is `60`, and `0` tries step 1 on every message. You can't turn the check
off, but a large number makes it rare. `/chain-status` shows when the next one is due.

### New

- **A fallback for a single model.** Map a model to another one under `fallbacks` in
  `model-chain.json`. Pi switches after three outage errors in a row, or at once when you hit a
  quota, and tries the first model again after `probeIntervalMinutes`. Unlike a chain, this
  lets Pi keep the prompt cache warm. You can override it per project or per run. See
  [the guide](https://github.com/woostack-labs/pi-model-chain/blob/v0.3.0/docs/configuration.md#fallbacks-for-a-selected-model).
- **Edits apply without a restart.** Changes to `model-chain.json` reach running Pi sessions
  within a few seconds. A turn in progress finishes on the old steps. If the file is invalid,
  Pi warns you and keeps the last valid version.
- **Compaction settings per step.** If Pi's `settings.json` has a `compaction.modelOverrides`
  entry for a step's own model, its `reserveTokens` now applies while the chain is on that
  step. It can only make compaction happen later than the `chain/<name>` entry does. See
  [the limits](https://github.com/woostack-labs/pi-model-chain/blob/v0.3.0/docs/configuration.md#compaction-per-step).

### Changed

- After every step has failed, your next message tries each step once, in order, and the chain
  continues on the first one that answers. Before, it refused every message until
  `/chain-reset`.
- If you edit the steps of a chain that a session is using, the session starts again at the new
  step 1 and tells you. Before, it also needed `/chain-reset`.

### Fixed

- A temporary server error (500, 502, 503, 504, 520 or 524) is retried, and can move the chain
  on, even when its text mentions authentication or permission. Before, it stopped the chain.
  Real login and permission errors still do.
- Usage limits that Pi itself won't retry, such as Z.ai's error 1308 or the Google AI Ultra
  monthly allowance, now move the chain on instead of stopping it.

### Pi versions

Works with Pi 1.6.0 to 1.11.0. We ran the tests on every Pi release in that range, with
scripted providers rather than live models. One part of the new single-model fallback needs Pi
1.9.0: switching at once on the Google AI Ultra monthly allowance. On older versions, that
switch takes three failed attempts. Node 22.19 or newer is still required.

### When you update

- A session that is already on a backup tries step 1 on its next message. One whose steps have
  all failed tries each step once.
- If you already have a `compaction.modelOverrides` entry for a model that is also a chain step,
  that chain may now compact later than before.
- To go back to 0.2.0, first remove `probeIntervalMinutes` and `fallbacks` from
  `model-chain.json`. Version 0.2.0 doesn't load a file that contains them.
- The project moved to [woostack-labs/pi-model-chain](https://github.com/woostack-labs/pi-model-chain)
  on GitHub. The npm package name is the same, and the old GitHub address redirects, so existing
  installs keep working.

## [0.2.0]

Chains now work with Pi's default retry settings, so you no longer need to change
`settings.json` before using them. Requires Node 22.19+; tested host is Pi 1.6.0. No
configuration or saved-state migration is needed: existing `model-chain.json` files and
session state keep working.

### Features

- The `/chain` model picker has a Providers column. Pick a provider to see only its
  models; left/right arrows move between columns and up/down move within one. Narrow
  terminals show a one-line provider row instead. Tab no longer switches providers.
  (#20, d8c3bed36d43)
- The footer shows the active provider, model, chain name and effort, plus any retry or
  failover in progress. (#14, 4601b8f95352)

### Fixes

- The extension no longer refuses to start with Pi's default retry settings. Each model
  still gets one attempt and two retries before the chain moves on. If
  `retry.provider.maxRetries` is above `0`, you get a one-time warning, because those
  provider retries run before the chain can fail over. (#14, 4601b8f95352)
- Prompt cache warming keeps working in compacted sessions. The extension now only hooks
  into turns while a `chain/*` model is selected, so sessions on a single model are
  untouched. (#16, be4e71773a9a)
- The `/chain` model picker lists the same models as Pi's `/model` picker. When you have
  set a model scope, models and efforts outside it are hidden, and a model that has left
  the scope or lost its login can't be picked. (#19, d4a128ce6009)

### Other changes

- The README is now a short landing page; the full guides moved to `docs/`. (#22,
  4d897bb6ee9f)
- Development-only updates that don't change the installed package: removed the Pullfrog
  review workflow (#13, 547517f0373b) and bumped typebox to 1.4.7 (#8, 2d59923aa631),
  oxfmt to 0.79.0 (#9, caad51bb1a9e) and oxlint to 1.94.0 (#10, 8631e5246620).

## [0.1.0]

First release. Requires Node 22.19+; tested host is Pi 1.6.0. Host peer dependencies are
wildcards by Pi's package format, not a compatibility promise.

- Add standalone named `chain/<name>` virtual selections with explicit
  operator-owned provider/model/effort chains and native Pi authentication.
- Enforce two same-target retries across quota/transient mixtures, sticky backups,
  terminal stops and a manual-reset exhaustion latch.
- Persist routing/reset state per session branch; provide idle-only
  `/chain-reset` and `/chain-status` without model-facing reset tools.
- Preserve raw failed drafts, omit them from future model projection and cancel
  recovery backoff through public Pi APIs. No subagent dependency or shared policy.
- Validate deterministic SDK and installed-package behavior on Pi 1.6.0 with
  Node.js 22.19.0 and 24. No live provider test, npm publication or
  compatibility claim beyond that baseline.
