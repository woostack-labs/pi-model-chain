# Troubleshooting

Run `/chain-status` first: it shows the current step, skipped steps with their reason, and any warnings.

| Symptom                                                     | What to do                                                                                                                                                                        |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `chain/…` entries or commands                            | Create a chain in `/chain`, or check the JSON and [field names](configuration.md) in `model-chain.json`. If the file is invalid when Pi starts, the extension doesn't load.       |
| Warning about provider retries                              | Set `retry.provider.maxRetries` back to `0` ([why](configuration.md#pis-retry-settings)).                                                                                         |
| `Unauthorized scoped target`                                | Add the step's model and effort to `--models` or `enabledModels` ([model scopes](configuration.md#model-scopes)). Logging in is not enough.                                       |
| `Unsupported exact effort` or `Virtual target is forbidden` | Use a real model and an effort it supports. The chain won't run until you fix the step.                                                                                           |
| Skipped steps, or no available step                         | Check the model ID, the provider login and image support, then run `/chain-reset`.                                                                                                |
| Chain stays on a backup                                     | Lower `probeIntervalMinutes` to check step 1 sooner, or run `/chain-reset`. A reset doesn't test whether the provider is back.                                                    |
| A provider error stops the chain                            | Check [which failures count](recovery.md#which-failures-count). If the error is a real outage or quota error, open an issue with its exact text, without keys or private content. |
