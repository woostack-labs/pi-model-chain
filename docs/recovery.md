# Recovery and safety boundaries

Which failures move a chain to its next target, how retries are counted, and what the extension does and does not guarantee.

- **Eligible failures:** Pi's public transient provider/transport classifier,
  interrupted connections/streams, and recognized quota/billing/credit-limit
  errors, including every provider limit Pi itself refuses to retry (for example a
  Google AI Ultra monthly allowance or a Z.ai `1308` usage-limit code). Error text is provider-dependent; unrecognized failures stop instead
  of guessing. Authentication/permission failures, invalid requests, refusals,
  cancellation and tool failures do not trigger fallback. A transient server status
  (500, 502, 503, 504, 520, 524) or a provider `isRetryable: true` hint stays eligible
  even when the message mentions authentication or permission, such as a 504
  "Authentication service timeout"; 401/403 stay terminal.
- **Exact retry budget:** state tracks failures by physical target, not Pi's
  native retry counter. Each target gets one initial attempt plus two retries
  regardless of `retry.enabled` or `retry.maxRetries`. Before a native retry
  could exceed three attempts, the virtual router advances. Quota failures,
  disabled native retries and remaining-budget recovery use the public
  settlement boundary. This also gives a backup its full two retries when a
  native counter carries over from a primary. If `retry.provider.maxRetries` is
  set above `0`, the extension warns once and reports it in `/chain-status`
  without modifying your settings.
- **Backoff and cancellation:** boundary recovery defers backoff to the next router
  invocation, where Pi provides a live abort signal. Escape/abort cancels that
  wait; it cannot dispatch another provider request or automatically resume it.
- **Stream/tool safety:** failed drafts remain in raw session history but supported
  `context_edit` entries omit them from future model projection. Incomplete calls
  in a failed draft do not execute; earlier completed tool/result pairs remain and
  their SDK invocations are not replayed. A model may independently request a
  similar action later: this is not an exactly-once external-side-effect guarantee.
- **Capabilities:** unsupported image targets are skipped rather than receiving
  fallback-generated placeholders. A warning records differing context/image
  capabilities. Pi still owns native image preparation and context compaction
  (the extension only cancels a threshold compaction the routed step does not need by
  its own settings; see [compaction per step](configuration.md#compaction-per-step));
  the extension does not truncate messages to force a fallback to fit. Context
  overflow remains Pi's native recovery, not a fallback-eligible failure.
- **Returning to step 1:** on a later step, the first turn after the probe interval
  (`probeIntervalMinutes`, default 60) since the switch or the last probe sends one
  request to step 1. The probe can run on the user request or, if the interval ends
  during the turn, on a tool-loop continuation, but at most once per user message. A
  probe runs only while the current step has no failures in progress. If step 1 answers, the chain stays on step 1. If it fails, the failed draft
  is omitted from the context and the current step answers the same turn with no
  backoff of its own (Pi's native retry may still apply its delay) and without spending
  any of its retries, so each probe costs at most one failed call. Neither the request that
  hands a failed probe back nor later tool rounds probe again in that turn, so
  `probeIntervalMinutes: 0` probes once per user message. A step 1 that is
  missing, unauthenticated or cannot take the conversation's images is not called; the
  interval restarts. A terminal probe failure (for example 401) stops the turn like any
  terminal failure; the chain stays on its current step.
- **Persistence:** branch-local custom entries store target identity, a chain
  fingerprint, failure count, skips, the exhaustion state and the time of the last
  switch or probe. A chain state saved by an earlier version without that time
  probes step 1 on its next turn. State survives
  reload, resume, compaction and tree navigation. Sessions and chains do not share
  a health cache. Selecting a physical model suspends this controller.
- **Exhaustion:** when every step has failed, the turn ends. The next user turn tries
  each step once, in order from step 1, with no retries and no extension backoff
  (Pi's native retry may still apply its delay). Each failed draft is omitted from the
  context. The first step that answers becomes the current step with its normal
  retry budget, and the turn continues on it. If every step fails again, the chain
  stays exhausted, so a turn while every provider is down costs at most one failed
  call per step. Retries and continuations inside an exhausted turn send no further
  calls. Status retains the final attempted target and failure count.
- **Direct requests:** compaction/summary and third-party direct registry calls use
  the active target read-only. They do not retry/advance the chain, initialize its
  state, or modify its counters. An unavailable active target stops a direct call.
- **Cost and attribution:** retries may incur charges. Native assistant messages
  retain physical provider/model/effort and known usage. Missing failed-attempt
  usage is unknown, not measured zero cost. Status never dumps prompts or keys;
  normal Pi transcript storage still contains the conversation and raw failures.

The `/chain`, `/chain-status` and `/chain-reset` commands have no model-facing tool
counterpart. Reset rejects while busy. In non-UI modes, status and reset print the same
readable summary as a custom message (with structured `details`); route decisions,
capability warnings and raw errors are available in session entries.
