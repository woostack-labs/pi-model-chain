# @howarewoo/pi-model-chain

[![npm version](https://img.shields.io/npm/v/@howarewoo/pi-model-chain)](https://www.npmjs.com/package/@howarewoo/pi-model-chain)
[![npm downloads](https://img.shields.io/npm/dm/@howarewoo/pi-model-chain)](https://www.npmjs.com/package/@howarewoo/pi-model-chain)

A [Pi coding agent](https://pi.dev) extension that lets you pick a named list of models, called a chain, and moves to the next model on the list when the current one keeps failing or runs out of credit.

![The /chain overlay listing three chains with status badges and ordered steps, above the model picker with a provider column, aligned context, cost, vision and auth columns and the inline effort strip.](docs/images/chain-manager.svg)

_The `/chain` overlay and model picker, drawn with example data._

## Why use it

Pi's own retries try the same model again. When a provider is down or your credit runs out, you have to notice and switch models yourself. A chain does that for you:

- When a model fails three times in a row with an outage, a dropped connection or a quota or credit error, Pi moves to the next model in the chain.
- A backup that works stays in use. Once an hour, the chain tries the first model again and goes back to it if it answers.
- Pi only uses the models you listed, in your order. Login and bad-request errors, refusals and cancellations stop the chain instead of moving on.
- Each session remembers where its chain is, even after `/reload`, a resumed session or compaction.

If you'd rather keep a single model selected, you can [give it a fallback](docs/configuration.md#fallbacks-for-a-selected-model) instead.

Chains apply to the main Pi session only. Subagents from [pi-subagents](https://github.com/woostack-labs/pi-subagents) don't use them ([how the two fit together](docs/coexistence.md)).

## Install

```sh
pi install npm:@howarewoo/pi-model-chain
```

It needs Node 22.19 or newer. Each release is tested with the Pi version pinned in its [package.json](package.json). The [changelog](CHANGELOG.md) says which other versions were tested. Extensions run with the same system permissions as Pi, so review the source before installing.

The project is actively maintained, with releases below 1.0. A minor release can change behavior, so read the [update notes](docs/installation.md#updates-and-rollback) before upgrading.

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

In an interactive session, pick `chain/work` in `/model` or `/chain` and use these commands:

```text
/chain         # create, edit, select and delete chains
/chain-status  # show the current step, the retries used, the next first-model check and any warnings
/chain-reset   # go back to the first model in the selected chain
```

## Documentation

| Topic                                                      | What it covers                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| [Using model chains](docs/usage.md)                        | Setting up, status, reset and editing a chain                              |
| [Manage chains with /chain](docs/chain-manager.md)         | The overlay, its keys, the model picker and saving                         |
| [Configuration reference](docs/configuration.md)           | `model-chain.json`, fallbacks, retry settings, model scopes and compaction |
| [Recovery and safety](docs/recovery.md)                    | Which failures switch models, retry counting, cost and tool runs           |
| [Troubleshooting](docs/troubleshooting.md)                 | Common problems and how to fix them                                        |
| [Installation and updates](docs/installation.md)           | Other install sources, updates, pinning and rollback                       |
| [Coexistence with pi-subagents](docs/coexistence.md)       | Running both extensions together                                           |
| [Attempt hook](docs/attempt-hook.md)                       | Let a local extension check a target before dispatch                       |
| [Security policy](SECURITY.md)                             | Reporting vulnerabilities and trust boundaries                             |
| [Local development](docs/development.md)                   | Working on the extension                                                   |
| [Releases](docs/releases.md) and [changelog](CHANGELOG.md) | How maintainers publish, and what changed in each version                  |

## License

MIT. See [LICENSE](LICENSE).
