# Configuration reference

The fields of `model-chain.json`, fallbacks for a single model, and how Pi's own retry, model scope and compaction settings apply to a chain.

The file lives in Pi's agent directory, `~/.pi/agent/model-chain.json` by default. [Edits apply without a restart](usage.md#edit-it).

```json
{
  "version": 1,
  "probeIntervalMinutes": 30,
  "chains": {
    "work": [
      { "provider": "anthropic", "model": "claude-sonnet-4-5", "effort": "high" },
      { "provider": "openai", "model": "gpt-4.1", "effort": "off" }
    ]
  },
  "fallbacks": {
    "anthropic/claude-opus-4-5:high": "openai/gpt-5:high",
    "anthropic/claude-opus-4-5:medium": "openai/gpt-5:medium"
  }
}
```

| Field                  | Contract                                                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`              | Required, exactly `1`.                                                                                                                                                            |
| `chains`               | Named, ordered lists of steps. The file needs at least one chain or fallback.                                                                                                     |
| Chain name             | Starts with an ASCII letter or digit, followed by letters, digits, `_` or `-`. Appears as `chain/<name>`.                                                                         |
| `provider`, `model`    | Required exact IDs from Pi's model catalogue. Spaces and patterns are rejected.                                                                                                   |
| `effort`               | Required: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. The model must support it.                                                                                 |
| `probeIntervalMinutes` | Optional whole number of minutes, `0` or more; default `60`. How long a session stays on a backup before it tries the first model again. `0` tries it once on every user message. |
| `fallbacks`            | Optional. Maps a single model to its fallback. See [below](#fallbacks-for-a-selected-model).                                                                                      |

Unknown fields, duplicate steps in a chain, and steps that point at another `chain/<name>` are errors. Don't put API keys in the file: they are rejected as unknown fields.

## Model scopes

If you use `--models` or `enabledModels`, include every step of the chain with its effort. Listing only `chain/<name>` isn't enough. The extension checks every step before each request, so one step outside the scope stops the whole chain rather than being skipped.

## Pi's retry settings

Chains work with Pi's default `retry` settings, and with any `retry.enabled` or `retry.maxRetries`. `retry.baseDelayMs` (default 2 seconds, doubling) and `retry.maxAgentDelayMs` (default 60 seconds) set the wait between attempts.

Keep `retry.provider.maxRetries` at `0`, Pi's default. Those retries run inside each attempt, so a higher value makes a failing model take longer to give up. The extension warns once if it isn't `0`, and never changes your settings.

## Fallbacks for a selected model

Pi warms the prompt cache only for the model you select. A chain is a virtual model, so a chain session never gets a warm cache. To keep a real model selected and still fall back, map it in `fallbacks`.

Both sides are `provider/model:effort`. The provider ends at the first `/` and the effort follows the last `:`, so model IDs that contain `/` or `:` work, for example `openrouter/vendor/model:free:high`. An empty value (`""`) means no fallback for that key. `chain/<name>` models, patterns and a model that falls back to itself are errors, and `chain/<name>` selections ignore `fallbacks`.

### How a fallback runs

- **Switching.** The [same failures](recovery.md#which-failures-count) count as for a chain. Three outage errors in a row, including Pi's own retries, switch the session to the fallback. A quota, credit or usage-limit error switches at once.
- **What carries over.** The failed request runs again on the fallback, which becomes the selected model. Your message is not sent twice, and [failed drafts and tool runs](recovery.md#drafts-and-tool-runs) are handled as in a chain.
- **When the fallback fails too.** It gets its own three attempts, whatever `retry.maxRetries` is. Then the turn stops with an error that starts `Model fallback out of budget`. The next user turn tries the primary once, then the fallback once, and stays on whichever answers.
- **Going back.** The first user turn after `probeIntervalMinutes` tries the primary once. If it answers, the session returns to it. If not, the same turn continues on the fallback and the interval starts again.
- **Choosing a model yourself** starts over on that model and effort. So does a host that sets the model, such as an RPC client. Resuming a session without naming a model restores the fallback and its probe timer.
- **Unusable fallbacks.** If the fallback is missing, has no login, doesn't support the effort or is outside `--models` or `enabledModels`, Pi doesn't switch. It warns once and stops the turn as if the fallback had failed.
- **Status.** `/chain-status` shows the primary, the fallback, which one is in use and when the next probe runs. In interactive mode the footer shows the same while the fallback is in use, and stays empty while the primary is healthy.

### Overrides per project and per process

Each of these replaces the one before it, key by key:

1. `fallbacks` in the agent directory's `model-chain.json`.
2. `<project>/.pi/model-chain.json`, where `<project>` is the directory Pi runs in. It holds only `fallbacks` (and optionally `"version": 1`), is read only when the project is trusted, and also applies without a restart.
3. The `PI_MODEL_CHAIN_FALLBACKS` environment variable.
4. The `--model-fallback` flag.

The variable and the flag take comma-separated `from=to` pairs:

```sh
PI_MODEL_CHAIN_FALLBACKS='anthropic/claude-opus-4-5:medium=openai/gpt-5:xhigh' pi
pi --model-fallback 'anthropic/claude-opus-4-5:medium=openai/gpt-5:xhigh'
```

`from=` with nothing after it turns that mapping off, and the single word `off` clears every layer before it. An invalid value is ignored with a warning in `/chain-status`.

Child processes inherit the variable, including a `pi` started from a bash tool. Set `PI_MODEL_CHAIN_FALLBACKS=off` for one that must not fall back.

## Compaction per step

Pi reads `compaction.modelOverrides` in its `settings.json` for the selected model, which under a chain is `chain/<name>`, and applies that entry to every step. The extension also checks the entry for the step in use, so each step can compact at its own point.

Say step 1 has a 1M-token window and step 2 a 500K window, and both should compact at about 300k tokens:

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

For `reserveTokens`, the step's own entry wins, then the `chain/<name>` entry, then Pi's ordinary `compaction.reserveTokens` and its default. Project settings still win over global ones for the same key.

Pi starts a compaction, and the extension can only cancel one that the step doesn't need yet. That sets these limits:

- The `chain/<name>` entry must carry the largest `reserveTokens` of any step, because Pi never compacts earlier than that entry allows.
- Give each step with a smaller context window its own entry. Without one it inherits the `chain/<name>` `reserveTokens`, which can be larger than its whole window, and then it compacts on every turn.
- A project setting that overrides a step's model needs its own `chain/<name>` entry in that project too, with at least the same `reserveTokens`.
- `keepRecentTokens` can't be set per step. Pi uses the `chain/<name>` entry's value, or its ordinary setting.
- Each cancelled compaction shows `Auto-compaction cancelled` in interactive mode and reaches other extensions as an aborted `session_compact_failed` event.

The extension never cancels a manual `/compact`, or a compaction that runs because the conversation no longer fits.
