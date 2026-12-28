# Optional attempt hook

A local Pi extension can mark a physical target temporarily unavailable. Offer one service **synchronously** on Pi's local event bus. Pi doesn't await bus handlers. Model-chain awaits the first service's `begin` and the corresponding `finish`.

```ts
import type { AttemptService, OfferAttemptService } from "@howarewoo/pi-model-chain";

const service: AttemptService = {
  async begin({ provider, model, api }) {
    const scope = resolveLocalScope(provider, model, api);
    if (!scope) return undefined;
    const lease = await scope.tryAcquire();
    if (!lease) return "unavailable";
    return { finish: (outcome) => lease.finish(outcome) };
  },
};
pi.events.on("model-chain.attempt.v1", (offer) => (offer as OfferAttemptService)(service));
```

Supply your own `resolveLocalScope`. Catalog IDs don't identify an account. Bind an unambiguous provider, opaque account scope and quota bucket locally, or return `undefined` to bypass. Keep secrets and identifying values out of the hook. Capture the exact lease in the callback, fence stale completions and expire abandoned leases in case the process exits.

- No service, a bypass or a rejected `begin` leaves dispatch unchanged. A denial spends no retry and gets no completion. Only model-chain chooses the next authorized step, returns from a probe or stops the turn.
- An admitted attempt gets one `finish` before the next attempt. A rejected `finish` doesn't change routing. Bound your own waits.
- This covers agent-loop requests on named chains and mapped real models, including Pi retries, continuations, switches, sweeps and probes. Provider-internal transport retries are part of the same attempt. Scans, direct calls (including summaries), cache warming and unmapped models are outside the hook.

## Outcomes

`AttemptOutcome.kind` is `success` for a completed stream, `aborted` for cancellation or `other` for failures without a recognized signal. Two outcomes carry more information:

- `rate-limited` is **unconfirmed** and has no reset. For `anthropic` on `anthropic-messages`, the last HTTP status must be 429 and the matching failed assistant message must carry the SDK's 429 `rate_limit_error` envelope with explicit throttling wording. Missing or ambiguous evidence stays `other`. A successful provider retry yields only `success`; Pi's agent-level retries are separate attempts, not independent sessions.
- Only `subscription-exhausted` includes `resetAt` (Unix milliseconds). It requires a matching failed stream and a terminal `openai-codex-responses` error or failed response from Pi's `provider_stream_event` with `usage_limit_reached` and an integer `resets_at` in Unix seconds, in the future by at most 31 days. Pi can render ordinary HTTP 429s as usage limits. That text is not confirmation.

[Anthropic 429s](https://platform.claude.com/docs/en/api/errors#error-codes) can also indicate spend caps. [Pi's Anthropic transport](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/src/api/anthropic-messages.ts) can expose headers on errors and successes, but `after_provider_response` has no model ID. Neither `Retry-After`, API reset headers nor the [unified header family](https://code.claude.com/docs/en/llm-gateway-protocol#response-headers) establishes a subscription reset for this hook. No headers or error text pass to the listener.
