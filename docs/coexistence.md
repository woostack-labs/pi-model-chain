# Coexistence with pi-subagents

You can install this extension together with [`@howarewoo/pi-subagents`](https://github.com/woostack-labs/pi-subagents). Neither changes how the other switches models.

- **Chains and fallbacks stop at the main session.** Subagents run in their own sessions, which load no installed extensions. This extension never retries, switches or records anything for a subagent, even when the subagent's model has a mapping in `fallbacks`. A subagent's failures never count against the main session's chain.
- **Subagents use their profile's own `fallback` list**, set in pi-subagents' `delegation.json`.
- **Resets are separate.** `/chain-reset` never changes a subagent's fallback, and `delegate_coordinate reset_fallback` never changes the main session's chain.
- **Nothing is shared.** This extension uses only `model-chain.json`, its own flag and environment variable, `model-chain.*` session entries, the `chain/<name>` models and its three commands. It adds no tools.

While the main session has `chain/<name>` selected, pi-subagents rejects a subagent that would inherit the main session's model, because it can't route a chain. Give that profile its own `model` or `fallback` list.
