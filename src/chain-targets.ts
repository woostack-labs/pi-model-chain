import { getSupportedThinkingLevels, type Message, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { identity, type Target } from "./config.ts";
import { hasImages } from "./eligibility.ts";

export interface State {
  version: 1;
  chain: string;
  fingerprint: string;
  index: number;
  target: string;
  failures: number;
  lastEntryId?: string;
  exhausted: boolean;
  pendingDelay: boolean;
  warnedCapabilities?: boolean;
  warnedProviderRetries?: boolean;
  skipped: { target: string; reason: string }[];
  /** When the chain last moved to a later step or probed step 1, in epoch milliseconds. */
  since?: number;
  /** The request in flight is a one-attempt probe of step 1. */
  probing?: boolean;
  /** The last probe failed eligibly: return to the current step at once, without backoff. */
  probeFailed?: boolean;
  /** After exhaustion, each step gets one attempt without retries or backoff until one answers. */
  sweep?: boolean;
  /** Entry ID of the user message whose turn last tried step 1: one probe per user turn. */
  probeTurn?: string;
}

export function validate(ctx: ExtensionContext, targets: Target[]) {
  for (const target of targets) {
    const model = ctx.modelRegistry.find(target.provider, target.model);
    if (model?.api === "pi-virtual")
      throw new Error(`Virtual target is forbidden: ${identity(target)}`);
    if (
      ctx.scopedModels.length &&
      !ctx.scopedModels.some(
        (scope) =>
          scope.model.provider === target.provider &&
          scope.model.id === target.model &&
          (!scope.thinkingLevel || scope.thinkingLevel === target.effort),
      )
    )
      throw new Error(`Unauthorized scoped target: ${identity(target)}`);
    if (model && !getSupportedThinkingLevels(model).includes(target.effort))
      throw new Error(`Unsupported exact effort: ${identity(target)}`);
    if (model && (!(model.contextWindow > 0) || !(model.maxTokens > 0)))
      throw new Error(`Unknown model limits: ${identity(target)}`);
  }
}
export function available(
  ctx: ExtensionContext,
  targets: Target[],
  state: State,
  messages: readonly Message[],
  activeOnly = false,
): { state: State; model?: Model<string> } {
  const skipped = [...state.skipped];
  for (
    let index = state.index;
    index < (activeOnly ? Math.min(state.index + 1, targets.length) : targets.length);
    index++
  ) {
    const target = targets[index];
    const model = ctx.modelRegistry.find(target.provider, target.model);
    let reason: string | undefined;
    if (!model) reason = "missing catalog model";
    else if (!ctx.modelRegistry.hasConfiguredAuth(model)) reason = "no configured authentication";
    else if (hasImages(messages) && !model.input.includes("image"))
      reason = "image input unsupported";
    if (reason) {
      skipped.push({ target: identity(target), reason });
      continue;
    }
    return {
      model: model!,
      state: {
        ...state,
        index,
        target: identity(target),
        failures: index === state.index ? state.failures : 0,
        skipped,
      },
    };
  }
  return { state: { ...state, exhausted: true, skipped } };
}
