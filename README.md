# @howarewoo/pi-model-chain

[![npm version](https://img.shields.io/npm/v/@howarewoo/pi-model-chain)](https://www.npmjs.com/package/@howarewoo/pi-model-chain)
[![npm downloads](https://img.shields.io/npm/dm/@howarewoo/pi-model-chain)](https://www.npmjs.com/package/@howarewoo/pi-model-chain)

A [Pi coding agent](https://pi.dev) extension that lets you pick a named list of models, called a chain, and moves to the next model on the list when the current one keeps failing or runs out of credit.

![The /chain overlay listing three chains with status badges and ordered steps, above the model picker with a provider column, aligned context, cost, vision and auth columns and the inline effort strip.](docs/images/chain-manager.svg)

_The `/chain` overlay and model picker, rendered from the production components with synthetic data. Not a terminal screenshot._

## Why use it

Pi's own retries try the same model again. When a provider is down or your credit runs out, you have to notice and switch models yourself. A chain does that switch for you:

- Each model in the chain gets one attempt and two retries. If all three fail with a provider outage, a dropped connection or a quota or credit error, Pi moves to the next model.
- A backup that works stays selected for later turns. Once an hour (you can change the interval), the chain sends one request to the first model again and goes back to it if it answers. A failed check costs one call, and the backup answers that turn.
- If every model in the chain fails, the next turn tries each model once, in order, with no retries. The first one that answers takes over, so a turn while everything is down costs one failed call per model. `/chain-reset` goes back to the first model straight away.
- Pi only moves to the models you listed, in your order. Logging in to a provider never adds it to a chain.
- Login, permission and bad-request errors, refusals and cancellations stop the chain. Pi doesn't hop to another provider to get around them.
- Each session remembers where its chain is, even after `/reload`, a resumed session or compaction.
- You build and edit chains in the [`/chain` overlay](docs/chain-manager.md), or in one JSON file.

Chains apply to the main Pi session only. Picking a single model turns the chain off, and subagents don't use your chain. If you use [pi-subagents](https://github.com/howarewoo/pi-subagents), give its profiles their own fallback chains ([how the two fit together](docs/coexistence.md)).

## Project status

Actively maintained, with releases below 1.0 (the npm badge shows the current version). It needs Node 22.19 or newer and is tested with Pi 1.8.0. Other Pi versions haven't been tested. Before 1.0, a minor release can change behavior, so read the [update notes](docs/installation.md#updates-and-rollback) before upgrading.

## Install

```sh
pi install npm:@howarewoo/pi-model-chain
```

To install from Git instead, run `pi install git:github.com/woostack-labs/pi-model-chain`. Install from only one source, or Pi loads the extension twice. Extensions run with the same system permissions as Pi, so review the source before installing. See [installation and updates](docs/installation.md) for updates, pinned versions and rollback.

## Quick start

Log in to the providers you want to use with Pi's `/login` command, then find their exact model IDs with `pi --list-models`.

Create `~/.pi/agent/model-chain.json` with your chain. Replace these example IDs with yours:

```json
{
  "version": 1,
  "chains": {
    "work": [
      { "provider": "anthropic", "model": "claude-sonnet-4-5", "effort": "high" },
      { "provider": "openai", "model": "gpt-4.1", "effort": "off" }
    ]
  }
}
```

Every provider you list can receive your conversation, so list only ones you trust with it.

Run a request through the chain:

```sh
pi --model chain/work -p "Say hello in five words"
```

Pi answers with the first model. If that model fails three times in a row with an outage or quota error, Pi sends the request to the next one. In an interactive session, pick `chain/work` in `/model` or `/chain` and use these commands:

```text
/chain         # create, edit, select and delete chains
/chain-status  # show the current step, the retries used, the next first-model check and any warnings
/chain-reset   # go back to the first model in the selected chain
```

Edits to `model-chain.json` reach running Pi sessions within a few seconds, with no restart or `/reload`. A turn already running finishes on its old steps. If the edited file is invalid, Pi keeps the last valid chains and warns once. A session whose chain's steps changed starts that chain again at step 1 on its next turn.

To check the first model every 30 minutes instead of every hour, add `"probeIntervalMinutes": 30` next to `"version"` ([configuration reference](docs/configuration.md)).

The [usage guide](docs/usage.md) covers the full setup, including the retry settings to leave alone.

### Fallbacks for a selected model

Pi warms the prompt cache only for the model you select. A chain is a virtual model, so a chain session never gets a warm cache. To keep a real model selected and still fall back, map it in `fallbacks`:

```json
{
  "version": 1,
  "fallbacks": {
    "anthropic/claude-sonnet-4-5:high": "openai/gpt-4.1:off"
  }
}
```

Keys and values are `provider/model:effort`, and the effort is whatever follows the last `:`. With `anthropic/claude-sonnet-4-5` selected at `high`:

- Three outage errors in a row, or one quota or usage-limit error, switch the session to `openai/gpt-4.1` at `off`. The failed request runs again there, without its failed drafts and without sending your message twice.
- The fallback gets its own three attempts. If they fail too, the turn stops, and the next turn tries the primary once, then the fallback once.
- On the fallback, the first turn after each probe interval (`probeIntervalMinutes`, default 60) tries the primary once. If it answers, the session stays on it.
- Picking a model yourself starts over on that model. A fallback outside `--models` or `enabledModels` is never used: Pi warns once and stops instead.
- `chain/<name>` selections ignore `fallbacks`.

`/chain-status` and the footer show the primary, the fallback in use and the next probe. You can override fallbacks for one project or one process:

- `<project>/.pi/model-chain.json` with only `fallbacks`, read in trusted projects and reloaded live.
- `PI_MODEL_CHAIN_FALLBACKS='from=to,from=to'` in the environment. `from=` with nothing after it turns that mapping off.
- `--model-fallback 'from=to,...'` on the command line, which beats the environment variable.

Each layer overrides the one before it key by key. Child `pi` processes inherit the environment variable. [Configuration](docs/configuration.md#fallbacks-for-a-selected-model) has the details.

### Compaction per step

Pi reads `compaction.modelOverrides` in `settings.json` for the selected model, which under a chain is `chain/<name>`, and applies it to every step. The chain extension also checks the entry for the step a turn is routed to, so each step can compact at its own point. Say step 1 has a 1M-token window and step 2 a 500K window, and both should compact at about 300k tokens:

```json
{
  "compaction": {
    "modelOverrides": {
      "chain/work": { "reserveTokens": 700000 },
      "anthropic/claude-sonnet-4-5": { "reserveTokens": 700000 },
      "openai/gpt-4.1": { "reserveTokens": 200000 }
    }
  }
}
```

For `reserveTokens`, the routed step's entry wins, then the `chain/<name>` entry, then Pi's ordinary `compaction.reserveTokens` and default. Project settings still win over global ones. Three limits come from Pi itself:

- **The `chain/<name>` entry must carry the largest `reserveTokens` of any step.** Pi only starts a compaction as early as that entry allows. The extension can cancel a compaction a step does not need yet, but it cannot start one earlier.
- **A project setting that overrides a step's model needs its own `chain/<name>` entry too.** If a project sets `reserveTokens: 800000` for step 1, also set at least `800000` on `chain/work` in that project.
- **`keepRecentTokens` per step is not supported.** Pi always uses the `chain/<name>` entry's value, or its own setting.

While the chain-wide threshold is lower than the step's, Pi starts a compaction that the extension cancels. In interactive mode, this shows `Auto-compaction cancelled` in the status line. [Configuration](docs/configuration.md#compaction-per-step) has the details.

## Documentation

| Topic                                                                                     | What it covers                                                          |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Using model chains](docs/usage.md)                                                       | Full setup, retry settings, status, reset and changed chains            |
| [Manage chains with /chain](docs/chain-manager.md)                                        | The overlay, its keys, the model picker and saving                      |
| [Configuration reference](docs/configuration.md)                                          | Every field in `model-chain.json`, model scopes and compaction per step |
| [Recovery and safety](docs/recovery.md)                                                   | Which failures switch models, retry counting, cost and tool runs        |
| [Troubleshooting](docs/troubleshooting.md)                                                | Common problems and how to fix them                                     |
| [Installation and updates](docs/installation.md)                                          | Host support, install sources, updates, pinning and rollback            |
| [Coexistence with pi-subagents](docs/coexistence.md)                                      | Running both extensions together                                        |
| [Local development](docs/development.md)                                                  | Checks, tests and the package test                                      |
| [Releases](docs/releases.md) and [changelog](CHANGELOG.md)                                | Publishing process and user-facing changes                              |
| [Security policy](SECURITY.md)                                                            | Reporting vulnerabilities and trust boundaries                          |
| [Contribution rules](https://github.com/woostack-labs/pi-model-chain/blob/main/AGENTS.md) | PR titles and changelog policy                                          |

## License

MIT. See [LICENSE](LICENSE).
