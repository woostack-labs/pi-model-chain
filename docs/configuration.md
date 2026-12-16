# Configuration reference

The fields of `model-chain.json`, how session model scopes apply to chain targets, and compaction settings per chain step.

| Field                  | Contract                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`              | Required, exactly `1`.                                                                                                                                                                              |
| `chains`               | Nonempty object of named, nonempty, ordered target arrays.                                                                                                                                          |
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

## Compaction per step

Compaction settings live in Pi's `settings.json`, not in `model-chain.json`. Under a
chain, Pi decides threshold compaction with the `compaction.modelOverrides` entry for
`chain/<name>` and the context window of the model the turn is routed to. Before a
threshold compaction runs, the extension resolves the routed step's own settings. For
each of `reserveTokens` and `keepRecentTokens`, it takes the first value from:

1. `compaction.modelOverrides["<provider>/<model>"]` for the routed step (step 1 during a probe);
2. `compaction.modelOverrides["chain/<name>"]`;
3. Pi's ordinary `compaction.reserveTokens` / `compaction.keepRecentTokens`, then Pi's defaults.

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
