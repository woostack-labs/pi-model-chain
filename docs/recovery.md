# Recovery and safety

Which failures move a chain to its next step, how retries are counted, and what the extension does and does not guarantee.

## Which failures count

These failures are retried and can move the chain on:

- provider outages and dropped connections, as Pi itself classifies them;
- quota, billing and credit errors, including every provider limit that Pi refuses to retry (for example a Google AI Ultra monthly allowance or a Z.ai `1308` usage-limit code);
- a server status of 500, 502, 503, 504, 520 or 524, or a provider `isRetryable: true` hint, even when the message mentions authentication or permission.

Login and permission errors, invalid requests, refusals and cancellations stop the turn, and so does any 401, 403, 404, 405 or 422 status. A failed tool call never moves the chain. Error text differs between providers, so an error the extension doesn't recognize also stops the turn. When a conversation no longer fits the model, Pi's own compaction handles it.

## Retries

Each step gets one attempt and two retries for these failures, then the chain moves on. Pi's own retry count doesn't change that, so a backup gets its full two retries even when Pi has already used some on the step before. Pi's [retry settings](configuration.md#pis-retry-settings) only change the wait between attempts. Pi's own retry delay can also apply after a failed probe or while every step is down.

Pressing Escape during that wait cancels it. No further request goes out, and the turn doesn't resume by itself.

A step is skipped, without using a retry, when its model is missing from Pi's catalogue, has no login, or can't take the images in the conversation. The extension never converts images or shortens messages to make a step fit. It warns once if the steps differ in context size or image support.

## Returning to step 1

On a later step, the first model request after the probe interval ([`probeIntervalMinutes`](configuration.md), default 60) goes to step 1 instead. The interval counts from the switch or the last probe. There is at most one probe per user message, and none while the current step is retrying.

If step 1 answers, the chain stays on it. If it fails, the current step answers the same turn without spending any of its retries, so a probe costs at most one failed call. A failure that stops the turn, such as a 401, still stops it, and the chain stays on its current step. A step 1 that would be skipped is not called; the interval starts again.

## When every step fails

The turn ends. The next user turn tries each step once, in order from step 1, with no retries. The first one that answers becomes the current step with its normal retries. If they all fail again, the chain stays exhausted, so a turn while everything is down costs one failed call per step.

## Drafts and tool runs

A failed draft stays in the session history but is left out of what later models see. A half-finished tool call in a failed draft never runs. Tool calls that completed earlier keep their results and are not run again, though a later model may ask for a similar action itself. This is not an exactly-once guarantee for effects outside Pi.

## What a session remembers

Each session branch stores its own step, failure count, skipped steps and last probe time. That survives reload, resume, compaction and moving around the session tree. Sessions and chains don't share what they learn about a provider. Selecting a single model suspends the chain.

Compaction, summaries and direct calls from other extensions use the current step as it is. They never retry, move the chain or change its counters, and they fail if that step is unavailable.

## Cost

Retries can cost money. Each answer records the real provider, model, effort and known usage. Missing usage on a failed attempt means unknown, not free. `/chain-status` never prints prompts or keys, but Pi's session files hold the conversation and the raw errors.
