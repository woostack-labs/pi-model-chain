# Using model chains

How to set up a chain, read its status, reset it and edit it.

## Set up a chain

1. Log in to each provider with Pi's `/login`. The extension uses Pi's own logins and stores no credentials.
2. Run `/chain`, press `^N`, name the chain and add steps from the [model picker](chain-manager.md). Or write `~/.pi/agent/model-chain.json` by hand, as in the [quick start](../README.md#quick-start). If you set `PI_CODING_AGENT_DIR`, the file goes in that directory instead.
3. Select `chain/<name>` in `/chain` or `/model`, or start Pi with `--model chain/<name>`.

You don't need to change Pi's `settings.json`. If you have changed Pi's retry settings, see [how they apply to a chain](configuration.md#pis-retry-settings).

## Check its status

`/chain-status` shows each step as active, failed over, skipped or exhausted, the retries used, when the chain next tries step 1, and any warnings.

In interactive mode the footer shows the model in use as `<provider>/<model> Chain-<name> <effort>`, followed by the step, retry, probe, exhausted or changed state when there is one. It clears when you select a single model.

Outside interactive mode, `/chain`, `/chain-status` and `/chain-reset` print the same summary as a message in the session. Its `details` field holds the status as structured data.

## Reset it

`/chain-reset` moves the selected chain back to its first available step, on the current branch only. It needs an idle session. It sends no model request, keeps the conversation and leaves other sessions alone.

Without a reset, the chain returns to step 1 [on its own](recovery.md#returning-to-step-1).

## Edit it

Saving in `/chain` takes effect immediately. Hand edits to `model-chain.json` reach running Pi sessions within a few seconds, with no `/reload` or restart. A turn that is already running finishes on its old steps.

If the edited file is invalid, Pi keeps the last valid chains and warns once for that version of the file.

If you change the steps of a chain that a session is using, the session starts it again at the new step 1 on its next turn and shows `Chain <name> changed; reset to step 1`.
