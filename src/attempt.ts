import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ATTEMPT_CHANNEL = "model-chain.attempt.v1";
export type AttemptCandidate = Readonly<{ provider: string; model: string; api: string }>;
export type AttemptOutcome =
  | { kind: "success" | "aborted" | "other" | "rate-limited" }
  | { kind: "subscription-exhausted"; resetAt: number };
export interface AttemptService {
  /** Return undefined to bypass, or capture the exact scope and lease in finish. */
  begin(
    candidate: AttemptCandidate,
  ): Promise<undefined | "unavailable" | { finish(outcome: AttemptOutcome): void | Promise<void> }>;
}
export type OfferAttemptService = (service: AttemptService) => void;

// Pi also renders ordinary HTTP 429s as usage limits. Only use a structured terminal
// stream event, never that text, a retry hint or the routing eligibility classifier.
function subscriptionReset(data: unknown): number | undefined {
  type Limit = { code?: unknown; type?: unknown; resets_at?: unknown };
  const event = data as (Limit & { error?: Limit; response?: { error?: Limit } }) | null;
  const error =
    event?.type === "response.failed"
      ? event.response?.error
      : event?.type === "error"
        ? (event.error ?? event)
        : undefined;
  if (!error || (error.code ?? error.type) !== "usage_limit_reached") return;
  if (event?.code !== undefined && event.code !== "usage_limit_reached") return;
  if (typeof error.resets_at !== "number" || !Number.isSafeInteger(error.resets_at)) return;
  const resetAt = error.resets_at * 1000;
  const remaining = resetAt - Date.now();
  if (remaining > 0 && remaining <= 31 * 86_400_000) return resetAt;
}

// Pi preserves the Anthropic SDK's status + JSON error envelope. A 429 can also
// mean a spend cap, so require an explicit throttle and skip more specific codes.
function claudeRateLimit(text: string): boolean {
  if (!text.startsWith("429 {")) return false;
  try {
    const body = JSON.parse(text.slice(4));
    const error = body.error;
    return (
      body.type === "error" &&
      error?.type === "rate_limit_error" &&
      error.details == null &&
      error.code == null &&
      error.error_code == null &&
      typeof error.message === "string" &&
      /\brate limit(?:s|ed)?\b|\btoo many requests\b/i.test(error.message) &&
      !/bill|credit|spend|budget|payment|balance|overage|funds/i.test(error.message) &&
      !/auth|permission|forbidden|access denied|api key|overload|outage|unavailable|network error/i.test(
        error.message,
      )
    );
  } catch {
    return false;
  }
}

export function attemptService(pi: ExtensionAPI): AttemptService | undefined {
  let service: AttemptService | undefined;
  const offer: OfferAttemptService = (candidate) => {
    service ??= candidate;
  };
  pi.events.emit(ATTEMPT_CHANNEL, offer);
  return service;
}

/** One agent-loop dispatch. Pi serializes turns and awaits message_end before any retry. */
export async function admit(
  pi: ExtensionAPI,
  service: AttemptService,
  model: Model<string>,
): Promise<boolean> {
  const { provider, id, api } = model;
  let attempt;
  try {
    attempt = await service.begin({ provider, model: id, api });
  } catch {
    // Optional service failures must not become provider errors.
    return true;
  }
  if (attempt === "unavailable") return false;
  if (!attempt) return true;

  const matches = (event: AttemptCandidate) =>
    event.provider === provider && event.model === id && event.api === api;
  let resetAt: number | undefined;
  let limitedAt: number | undefined;
  const detach: (() => void)[] = [];
  const finish = async (outcome: AttemptOutcome) => {
    if (!detach.length) return;
    for (const off of detach.splice(0)) off();
    try {
      await attempt.finish(outcome);
    } catch {
      // A failed notification must not change routing or replay a completed request.
    }
  };
  if (api === "openai-codex-responses")
    detach.push(
      pi.on("provider_stream_event", (event) => {
        if (matches(event)) resetAt = subscriptionReset(event.data);
      }),
    );
  if (provider === "anthropic" && api === "anthropic-messages") {
    // Response events have no model ID and can include earlier provider retries.
    // On HTTP failure Pi starts the message with the terminal SDK error, before
    // fallback can annotate it at message_end. Require both signals on this turn.
    let lastStatus: number | undefined;
    detach.push(
      pi.on("after_provider_response", ({ status }) => {
        lastStatus = status;
      }),
      pi.on("message_start", ({ message }) => {
        if (
          message.role === "assistant" &&
          matches(message) &&
          message.stopReason === "error" &&
          lastStatus === 429 &&
          claudeRateLimit(message.errorMessage ?? "")
        )
          limitedAt = message.timestamp;
      }),
    );
  }
  detach.push(
    pi.on("message_end", async ({ message }) => {
      if (message.role !== "assistant") return;
      if (message.stopReason === "aborted") return finish({ kind: "aborted" });
      if (matches(message)) {
        if (
          message.stopReason === "error" &&
          limitedAt !== undefined &&
          limitedAt === message.timestamp
        )
          return finish({ kind: "rate-limited" });
        if (message.stopReason === "error" && resetAt && resetAt > Date.now())
          return finish({ kind: "subscription-exhausted", resetAt });
        if (["stop", "length", "toolUse"].includes(message.stopReason))
          return finish({ kind: "success" });
      }
      return finish({ kind: "other" });
    }),
    pi.on("agent_end", () => finish({ kind: "aborted" })),
    pi.on("session_shutdown", () => finish({ kind: "aborted" })),
  );
  return true;
}
