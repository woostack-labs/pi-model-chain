# Using model chains

The full setup walkthrough, the retry settings that matter, and how status and reset work. The [README](../README.md#quick-start) has the short version.

1. Configure native provider authentication with Pi's `/login` or existing provider
   configuration. This extension does not provision accounts, copy credentials,
   discover new destinations, or read project-local chains. A trusted project's
   `.pi/model-chain.json` can only override [fallbacks](configuration.md#fallbacks-for-a-selected-model).
2. Run **`/chain`**, press `^N`, name the chain and add steps from the model picker
   (see [Manage chains](chain-manager.md)). Or create
   **`~/.pi/agent/model-chain.json`** yourself (or `model-chain.json` in the agent
   directory selected by `PI_CODING_AGENT_DIR`), replacing these illustrative IDs with
   exact physical model IDs from your Pi catalogue:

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

   **Listing a provider authorizes sending the conversation to it.** Cross-provider
   routing is never inferred from your credentials or catalogue. Choose only
   destinations you permit to receive that data.

3. Select **`chain/work`** in `/chain` or `/model`. In print mode, use `pi --model chain/work -p 'your request'`.
   No `settings.json` changes are required: chains work with Pi's default retry settings
   and any `retry.enabled` or `retry.maxRetries` configuration. `retry.baseDelayMs` and
   `retry.maxAgentDelayMs` control backoff timing (defaults are 2-second exponential
   backoff and a 60-second cap). Keep `retry.provider.maxRetries` at `0` (Pi's default)
   so provider-level retries do not run before chain failover; the extension warns if it
   is non-zero and never modifies your settings.
4. Use `/chain-status` to see each step marked active, failed over, skipped or
   exhausted, the current step, when the chain next tries step 1, the retry budget
   used, and any diagnostics or warnings. In interactive
   mode, the footer status also tracks the active model live as
   `<provider>/<model> Chain-<name> <effort>` (with retry, step, probe, exhausted or
   changed state when applicable) and clears when a physical model is selected.
   If a backup takes over, subsequent successful turns continue using that backup.
   After the probe interval (`probeIntervalMinutes`, default 60 minutes), the next
   turn tries step 1 once; the chain returns to step 1 if it answers and otherwise
   stays on the backup for that turn and the next interval. If every step fails, the
   next turn tries each step once, in order, and continues on the first that answers. See [Recovery and safety](recovery.md).
5. When Pi is idle, run `/chain-reset` to return **only the selected chain on
   the current branch** to its first available authorized target right away. Reset does not
   send a model request, clear conversation history or reset other sessions.

Edits to the config file reach running Pi sessions within a few seconds, without `/reload`
or a restart; `/chain` saves take effect immediately. A new chain can be selected straight
away and a deleted one disappears from `/model`. A turn that is already running finishes on
the steps it started with; the new file applies once it settles. If the edited file is not
valid JSON or fails validation, Pi keeps the last valid chains and warns once for that
version of the file.

If an existing chain's steps change, a session never reinterprets its saved step index
against the new steps. The chain shows `changed · restarts at step 1` and its next turn
starts again at the new step 1, with a one-line `Chain <name> changed; reset to step 1`
notice in the session.
