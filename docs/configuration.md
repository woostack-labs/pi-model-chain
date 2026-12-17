# Configuration reference

The fields of `model-chain.json`, fallbacks for a selected model, how session model scopes apply to chain targets, and compaction settings per chain step.

| Field                  | Contract                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`              | Required, exactly `1`.                                                                                                                                                                              |
| `chains`               | Object of named, nonempty, ordered target arrays. Required unless `fallbacks` is set; the file needs at least one chain or fallback.                                                                |
| `fallbacks`            | Optional object mapping a selected real model to its fallback, both as `provider/model:effort`. See [Fallbacks for a selected model](#fallbacks-for-a-selected-model).                              |
| Chain name             | Starts with an ASCII letter/digit, followed by letters/digits, `_` or `-`. Appears as `chain/<name>`.                                                                                               |
| `provider`, `model`    | Required exact catalogue IDs. Whitespace and glob-pattern characters are rejected. No automatic discovery of backups.                                                                               |
| `effort`               | Required: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; must be supported by that physical model without clamping.                                                                   |
| `probeIntervalMinutes` | Optional whole number of minutes, `0` or more; default `60`. How long a chain stays on a later step before it tries step 1 again. Applies to every chain. `0` tries step 1 once on every user turn. |

Example with a 30-minute probe interval:

```json
{
  "version": 1,
  "probeIntervalMinutes": 30,
  "chains": {
    "work": [
      { "provider": "anthropic", "model": "claude-sonnet-4-5", "effort": "high" },
      { "provider": "openai", "model": "gpt-4.1", "effort": "off" }
    ]
  }
}
```

The `/chain` overlay keeps `probeIntervalMinutes` when it saves the file.

Unknown fields (including secrets), duplicate exact provider/model/effort targets,
virtual targets and unsupported efforts are errors. Missing catalogue entries and
absent configured authentication are availability skips, **not** new permissions.
The complete chain is checked against session model/effort scopes before dispatch,
even if an earlier target is missing. If you use `--models` or `enabledModels`,
include every chain target with its allowed effort; scoping only the virtual model
does not authorize its physical targets. A revoked scope stops recovery rather
than skipping to another provider.

## Fallbacks for a selected model

`fallbacks` maps the model and effort you select to the model and effort Pi switches the
session to when it fails. Both sides are `provider/model:effort`. The provider ends at the
first `/` and the effort follows the last `:`, so model IDs that contain `/` or `:` work, for
example `openrouter/vendor/model:free:high`.

```json
{
  "version": 1,
  "fallbacks": {
    "anthropic/claude-opus-4-5:high": "openai/gpt-5:high",
    "anthropic/claude-opus-4-5:medium": "openai/gpt-5:medium",
    "anthropic/claude-sonnet-4-5:medium": "openai/gpt-5:low"
  }
}
```

The file may hold `fallbacks` without `chains`, and the `/chain` overlay keeps `fallbacks`
when it saves. Each side must be an exact provider, model and valid effort; `chain/<name>`
models, patterns and a model that falls back to itself are errors. An empty value (`""`)
means no fallback for that key. Whether the fallback model exists, has authentication,
supports the effort and is inside the session's model scope is checked when Pi switches.

### How a fallback runs

- Only a real model selected with a mapped effort falls back. `chain/<name>` selections
  ignore `fallbacks` and route exactly as before.
- Eligible failures are the ones a chain step recovers from (see
  [Recovery and safety](recovery.md)). Three outage errors in a row, counting Pi's own
  retries, switch the session to the fallback. A quota, credit or usage-limit error
  switches at once. Authentication, permission and invalid-request errors, refusals and
  cancellations are left to Pi.
- The switch uses Pi's own model selection, so the fallback is the selected model from then
  on and Pi warms its cache if it supports warming. The failed request runs again on the
  fallback without the failed drafts. Completed tool calls and their results stay, a
  half-streamed tool call never runs, and the user message is not sent again.
- The fallback has its own budget: three attempts with Pi's backoff
  (`retry.baseDelayMs`, `retry.maxAgentDelayMs`). That holds whatever `retry.maxRetries` is,
  including `0` or `1`. When the fallback fails too, the turn stops with an error that
  starts `Model fallback out of budget`, which also stops Pi's own retry. The next user turn
  tries the primary once, then the fallback once, and stays on whichever answers.
- On the fallback, the first user turn after `probeIntervalMinutes` (default 60) tries the
  primary once, at most once per user message. If it answers, the session returns to the
  primary for later turns. If it fails, the same turn continues on the fallback at once and
  the next probe waits a full interval.
- Selecting a model or effort yourself, or a host such as an RPC client setting the model,
  starts over on that selection. Resuming a session without a model restores the fallback
  and its probe timer; resuming with a model starts on that model.
- If `--models` or `enabledModels` scopes the session and the fallback is outside the scope
  (with its effort, when the scope pins one), Pi does not switch. It warns once and stops the
  turn as if the fallback had failed.
- `/chain-status` shows the primary, the fallback, whether the session is on it and when the
  next probe runs. In interactive mode the footer shows the fallback in use, its primary and
  the minutes until the next probe, and stays empty while the primary is healthy.

Pi's prompt-cache warming stops for good in a compacted session while any extension keeps an
`agent_before_settle` or `turn_end` handler registered. The fallback registers its settle
handler only after a failure and removes it before the run settles, so warming continues on
the primary.

### Overrides per project and per process

Fallbacks come from four layers. Each layer replaces the one before it key by key:

1. `fallbacks` in `~/.pi/agent/model-chain.json` (the agent directory's file).
2. `<project>/.pi/model-chain.json`, where `<project>` is the directory Pi runs in. It holds
   only `fallbacks` (and optionally `"version": 1`), is read only when the project is
   trusted, and reloads live like the global file.
3. The `PI_MODEL_CHAIN_FALLBACKS` environment variable.
4. The `--model-fallback` flag.

The environment variable and the flag take comma-separated `from=to` pairs. `from=` with
nothing after it turns that mapping off, and the single word `off` clears every layer below.
An invalid value is ignored with a warning in `/chain-status`; Pi still starts.

For example, a project that wants `xhigh` on the fallback for `medium` sessions:

```json
{ "fallbacks": { "anthropic/claude-opus-4-5:medium": "openai/gpt-5:xhigh" } }
```

or, for one process:

```sh
PI_MODEL_CHAIN_FALLBACKS='anthropic/claude-opus-4-5:medium=openai/gpt-5:xhigh' pi
pi --model-fallback 'anthropic/claude-opus-4-5:medium=openai/gpt-5:xhigh'
```

Child processes inherit the environment variable, including `pi` started from a bash tool.
Pi removes only its own session and model variables from that environment, so a nested `pi`
falls back the same way. Set `PI_MODEL_CHAIN_FALLBACKS=off` for a process that must not.
Subagents from pi-subagents run inside the parent process and load no installed extensions,
so their own profile fallback is the only one that applies to them
([coexistence](coexistence.md)).

## Compaction per step

Compaction settings live in Pi's `settings.json`, not in `model-chain.json`. Under a
chain, Pi decides threshold compaction with the `compaction.modelOverrides` entry for
`chain/<name>` and the context window of the model the turn is routed to. Before a
threshold compaction runs, the extension resolves the routed step's own `reserveTokens`,
taking the first value from:

1. `compaction.modelOverrides["<provider>/<model>"]` for the routed step (step 1 during a probe);
2. `compaction.modelOverrides["chain/<name>"]`;
3. Pi's ordinary `compaction.reserveTokens`, then Pi's default.

Pi merges project settings over global ones per key, and the extension reads that merged
view, so a project value still wins for the same key. If the context is still below the
step's own threshold (`contextWindow - reserveTokens`), the extension cancels the
compaction. Overflow compaction and manual `/compact` are never cancelled.

Example for a chain whose 1M-window step 1 and 500K-window step 2 should both compact at about
300k tokens:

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

Without the step entries, Pi would apply `reserveTokens: 700000` to the 500K step, so its
threshold would fall below zero and it would compact on every turn.

Limits, because Pi starts compaction and the extension can only cancel it:

- The `chain/<name>` entry must carry the largest `reserveTokens` of any step. Pi never
  compacts earlier than that entry implies, so a step whose own entry asks for an earlier
  threshold does not get it.
- A project setting that overrides a step's model needs its own `chain/<name>` entry in
  that project too, with at least the same `reserveTokens`.
- `keepRecentTokens` per step is not supported. Pi cuts the history with the
  `chain/<name>` entry's value, or its ordinary setting.
- Each cancelled compaction is reported as `Auto-compaction cancelled` in interactive mode
  and as an aborted `session_compact_failed` event to other extensions.
