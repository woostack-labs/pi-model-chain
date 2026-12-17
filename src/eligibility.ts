import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";

/**
 * Whether Pi itself classifies the error as a provider limit that it will not retry, such as a
 * plan allowance or a provider's usage-limit code. Pi exports no classifier for its limit list,
 * but `isRetryableAssistantError` checks that list before its transient-status list, so an
 * error stays non-retryable even with a transient status appended exactly when Pi sees a limit.
 */
function piProviderLimit(error: string): boolean {
  if (!error) return false;
  const probe = { role: "assistant", stopReason: "error", errorMessage: `${error}\n503` };
  return !isRetryableAssistantError(probe as AssistantMessage);
}

/** Credit, quota or usage-limit exhaustion, which providers can report in any status envelope. */
export function quotaExhausted(error: string): boolean {
  return (
    /insufficient_quota|quota (?:exceeded|exhausted)|exhausted quota|out of (?:budget|credits)|(?:insufficient|exhausted) credits|credits exhausted|credit balance|payment required|billing|usage.limit|usage limit|available balance|GoUsageLimitError|FreeUsageLimitError/i.test(
      error,
    ) || piProviderLimit(error)
  );
}

/** Whether a failed response may move to another model: outages, dropped connections, quota. */
export function eligible(message: AssistantMessage): boolean {
  if (message.stopReason !== "error" || isContextOverflow(message)) return false;
  const error = message.errorMessage ?? "";
  // Cancellations, refusals and explicit client-error statuses stay terminal whatever else the text says.
  if (/\b(401|403|404|405|422)\b|refusal|content.policy|cancel|abort/i.test(error)) return false;
  // A transient server status or a provider retry hint outranks auth-like wording, because gateways
  // report upstream auth-service timeouts as 5xx with "authentication" in the message.
  const transient = /\b(?:500|502|503|504|520|524)\b|"isRetryable"\s*:\s*true/i.test(error);
  if (
    !transient &&
    /unauthori[sz]ed|authentication|permission|access.denied|forbidden/i.test(error)
  )
    return false;
  // Providers can report credit/usage exhaustion in a 400 invalid_request_error envelope.
  if (quotaExhausted(error)) return true;
  if (/\b400\b|invalid.request/i.test(error)) return false;
  return (
    transient ||
    isRetryableAssistantError(message) ||
    /connection reset|socket hang up|premature close|interrupted stream|network error/i.test(error)
  );
}
export function hasImages(messages: readonly Message[]): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((block) => block.type === "image"),
  );
}
