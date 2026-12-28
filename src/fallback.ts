import { setTimeout as delay } from "node:timers/promises";
import {
  getSupportedThinkingLevels,
  retryDelayMs,
  type AssistantMessage,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { admit, attemptService, type AttemptService } from "./attempt.ts";
import {
  DEFAULT_PROBE_INTERVAL_MINUTES,
  identity,
  parseFallbackList,
  parseTarget,
} from "./config.ts";
import { eligible, quotaExhausted } from "./eligibility.ts";
import { formatFallbackFooter, formatFallbackStatus } from "./fallback-status.ts";

export const FALLBACK_ENTRY = "model-chain.fallback.v1";
export const FALLBACK_STATUS_KEY = "model-chain-fallback";
export const FALLBACK_ENV = "PI_MODEL_CHAIN_FALLBACKS";
export const FALLBACK_FLAG = "model-fallback";
/** Attempts per model for outages: 1 attempt and 2 retries, like a chain step. */
export const FALLBACK_ATTEMPTS = 3;

/** Branch-local fallback state, persisted in `model-chain.fallback.v1` entries. */
export interface FallbackState {
  version: 1;
  /** The selected model the session falls back from, as `provider/model:effort`. */
  primary: string;
  /** The model the session switched to. Set while on the fallback. */
  fallback?: string;
  /** Eligible failures in a row on the model in use. */
  failures: number;
  /** Both models failed. The next user turn tries the primary once, then the fallback once. */
  exhausted: boolean;
  /** One attempt per model until one answers, after exhaustion. */
  sweep?: boolean;
  /** The request in flight is a one-attempt probe of the primary. */
  probing?: boolean;
  /** When the session moved to the fallback or last probed the primary, in epoch milliseconds. */
  since?: number;
}

/** Fallback mappings by layer. `null` is `off`: it clears every lower layer. */
type Mappings = Record<string, string> | null;
export type FallbackLayer = "global" | "home" | "env" | "flag";
const ORDER: FallbackLayer[] = ["global", "home", "env", "flag"];

export interface FallbackOptions {
  /** Raw `PI_MODEL_CHAIN_FALLBACKS` value; defaults to the process environment. */
  env?: string;
  /** Minutes on the fallback before the primary is tried again. */
  probeIntervalMinutes?: () => number | undefined;
  /** Current time in epoch milliseconds; tests replace it. */
  now?: () => number;
  /** Where warnings go; defaults to a UI notification, or stderr without a UI. */
  warn?: (message: string, ctx?: ExtensionContext) => void;
}

export interface FallbackView {
  primary: string;
  /** The mapped fallback, or the one in use. */
  fallback?: string;
  state?: FallbackState;
  /** When the next user turn on the fallback tries the primary, in epoch milliseconds. */
  nextProbe?: number;
}

/** A per-process layer: comma-separated `from=to` pairs, or `off` to clear lower layers. */
function parseLayer(text: string | undefined): Mappings | undefined {
  if (text === undefined || !text.trim()) return undefined;
  return text.trim().toLowerCase() === "off" ? null : parseFallbackList(text);
}
const BUDGET = "out of budget";

/**
 * Fall back from a selected real model to a mapped real model after eligible failures, and
 * probe the primary again later. The real model stays selected, so Pi warms its prompt cache;
 * `chain/<name>` selections are never touched. Boundary hooks attach only after a failure and
 * detach at the next settle: a registered `agent_before_settle` handler stops cache warming in
 * compacted sessions.
 */
export function installFallback(pi: ExtensionAPI, options: FallbackOptions = {}) {
  const clock = options.now ?? Date.now;
  const layers: Partial<Record<FallbackLayer, Mappings>> = {};
  const problems: Partial<Record<FallbackLayer, string>> = {};
  let state: FallbackState | undefined;
  let pending:
    | { timestamp: number; action: "retry" | "switch" | "stop"; failures: number }
    | undefined;
  let backoff: number | undefined;
  let settleHook: (() => void) | undefined;
  let contextHook: (() => void) | undefined;
  let switching = false;
  let flagRead = false;
  const warned = new Set<string>();
  const warn = (message: string, ctx?: ExtensionContext) => {
    if (options.warn) return options.warn(message, ctx);
    if (ctx?.hasUI) ctx.ui.notify(message, "warning");
    else console.warn(message);
  };
  const warnOnce = (message: string, ctx?: ExtensionContext) => {
    if (warned.has(message)) return;
    warned.add(message);
    warn(message, ctx);
  };

  function setLayer(layer: FallbackLayer, text: string | undefined, ctx?: ExtensionContext) {
    try {
      layers[layer] = parseLayer(text);
      delete problems[layer];
    } catch (error) {
      delete layers[layer];
      problems[layer] = `Ignoring ${layer === "env" ? FALLBACK_ENV : `--${FALLBACK_FLAG}`}: ${
        error instanceof Error ? error.message : error
      }`;
      warnOnce(problems[layer], ctx);
    }
  }
  setLayer("env", options.env ?? process.env[FALLBACK_ENV]);
  pi.registerFlag(FALLBACK_FLAG, {
    type: "string",
    description: `Model fallbacks for this process (from=to,...; "off" disables). Beats ${FALLBACK_ENV}.`,
  });

  /** The merged fallbacks: global < home < env < flag, key by key; an empty value disables. */
  function mappings(): Record<string, string> {
    let merged: Record<string, string> = {};
    for (const layer of ORDER) {
      const value = layers[layer];
      if (value === null) merged = {};
      else if (value) merged = { ...merged, ...value };
    }
    return Object.fromEntries(Object.entries(merged).filter(([, to]) => to));
  }
  const intervalMs = () =>
    (options.probeIntervalMinutes?.() ?? DEFAULT_PROBE_INTERVAL_MINUTES) * 60_000;
  const onFallback = (s: FallbackState) => !!s.fallback && !s.probing;
  const inUse = (s: FallbackState) => (onFallback(s) ? s.fallback! : s.primary);
  const fresh = (primary: string): FallbackState => ({
    version: 1,
    primary,
    failures: 0,
    exhausted: false,
  });
  function selection(ctx: ExtensionContext): string | undefined {
    const model = ctx.model;
    if (!model || model.provider === "chain" || model.api === "pi-virtual") return undefined;
    return identity({
      provider: model.provider,
      model: model.id,
      effort: pi.getThinkingLevel() as ModelThinkingLevel,
    });
  }
  const save = () => {
    if (state) pi.appendEntry(FALLBACK_ENTRY, state);
  };
  function valid(data: unknown): data is FallbackState {
    const s = data as Partial<FallbackState> | undefined;
    return (
      !!s &&
      s.version === 1 &&
      typeof s.primary === "string" &&
      (s.fallback === undefined || typeof s.fallback === "string") &&
      Number.isInteger(s.failures) &&
      typeof s.exhausted === "boolean" &&
      (s.since === undefined || Number.isFinite(s.since))
    );
  }
  /** Take the branch's saved state when it belongs to the selected model. */
  function restore(ctx: ExtensionContext) {
    pending = undefined;
    const entry = ctx.sessionManager
      .getBranch()
      .findLast((item) => item.type === "custom" && item.customType === FALLBACK_ENTRY);
    const key = selection(ctx);
    state = undefined;
    if (entry?.type !== "custom" || !valid(entry.data) || !key) return;
    // An interrupted probe resumes on whichever model the session restored.
    const saved: FallbackState = { ...entry.data, probing: false };
    if (saved.fallback ? key === saved.fallback : key === saved.primary) state = saved;
  }

  async function select(
    ctx: ExtensionContext,
    spec: string,
    fallback: boolean,
    service?: AttemptService,
  ) {
    const target = parseTarget(spec);
    const model = ctx.modelRegistry.find(target.provider, target.model);
    let problem: string | undefined;
    if (!model) problem = "missing catalog model";
    else if (model.api === "pi-virtual") problem = "virtual models cannot be fallbacks";
    else if (!ctx.modelRegistry.hasConfiguredAuth(model)) problem = "no configured authentication";
    else if (!getSupportedThinkingLevels(model).includes(target.effort))
      problem = `effort ${target.effort} unsupported`;
    else if (
      fallback &&
      ctx.scopedModels.length &&
      !ctx.scopedModels.some(
        (scope) =>
          scope.model.provider === target.provider &&
          scope.model.id === target.model &&
          (!scope.thinkingLevel || scope.thinkingLevel === target.effort),
      )
    )
      problem = "outside the session model scope (--models or enabledModels)";
    if (problem || !model) return problem;
    // Only a denial redirects a live turn here. A selection between turns is not
    // an attempt: Pi can still cancel it before the next turn_start.
    if (service) {
      const before = state;
      if (
        !before ||
        !(await admit(pi, service, model)) ||
        ctx.signal?.aborted ||
        state !== before ||
        selection(ctx) !== inUse(before) ||
        mappings()[before.primary] !== spec
      )
        return "unavailable";
    }
    switching = true;
    try {
      if (!(await pi.setModel(model))) return "no configured authentication";
      pi.setThinkingLevel(target.effort);
    } finally {
      switching = false;
    }
    return undefined;
  }

  function switchToFallback(current: FallbackState, to: string) {
    state = {
      ...current,
      fallback: to,
      failures: 0,
      probing: false,
      since: current.probing ? current.since : clock(),
    };
    save();
  }

  function detach() {
    settleHook?.();
    settleHook = undefined;
    contextHook?.();
    contextHook = undefined;
  }
  /** Arm the one-shot settle hook that continues a recoverable failure. */
  function arm() {
    settleHook ??= pi.on("agent_before_settle", (event, ctx) => {
      settleHook?.();
      settleHook = undefined;
      const action = pending;
      pending = undefined;
      if (!action || !state || action.action === "stop") return;
      const last = ctx.sessionManager
        .getBranch()
        .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
      // Pi's own retry already answered or moved past this failure.
      if (
        last?.type !== "message" ||
        last.message.role !== "assistant" ||
        last.message.stopReason !== "error" ||
        last.message.timestamp !== action.timestamp
      )
        return;
      if (action.action === "retry") {
        const retry = pi.getSettings().retry;
        backoff = retryDelayMs(
          {
            baseDelayMs: retry?.baseDelayMs ?? 2000,
            maxAgentDelayMs: retry?.maxAgentDelayMs ?? 60000,
          },
          Math.max(1, action.failures),
        );
        // The boundary has no live abort signal; wait in the next request's context instead.
        contextHook ??= pi.on("context", async (_event, context) => {
          contextHook?.();
          contextHook = undefined;
          const wait = backoff ?? 0;
          backoff = undefined;
          await delay(wait, undefined, { signal: context.signal }).catch(() => undefined);
        });
      }
      return {
        entries: [
          ...event.entries,
          { type: "context_edit" as const, targetId: last.id, replacement: null },
          { type: "custom" as const, customType: FALLBACK_ENTRY, data: state },
        ],
        continue: true,
      };
    });
  }

  function syncStatus(ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.setStatus(FALLBACK_STATUS_KEY, footer(ctx));
  }
  function view(ctx: ExtensionContext): FallbackView | undefined {
    const key = selection(ctx);
    const current = state && (onFallback(state) ? key === state.fallback : key === state.primary);
    if (current && state) {
      const nextProbe =
        onFallback(state) && !state.exhausted ? (state.since ?? 0) + intervalMs() : undefined;
      return {
        primary: state.primary,
        fallback: state.fallback ?? mappings()[state.primary],
        state,
        nextProbe,
      };
    }
    const fallback = key ? mappings()[key] : undefined;
    return key && fallback ? { primary: key, fallback } : undefined;
  }
  const footer = (ctx: ExtensionContext) => {
    const current = view(ctx);
    return current && formatFallbackFooter(current, clock());
  };
  /** Status lines for `/chain-status`; undefined when no fallback applies to the selected model. */
  function status(ctx: ExtensionContext): string[] | undefined {
    const notes = ORDER.flatMap((layer) =>
      problems[layer] ? [`Warning: ${problems[layer]}`] : [],
    );
    const current = view(ctx);
    const lines = current ? formatFallbackStatus(current, clock(), intervalMs() / 60_000) : [];
    return lines.length || notes.length ? [...lines, ...notes] : undefined;
  }
  /** Give up on this turn, and stop Pi's own retry from sending another request. */
  function exhaust(message: AssistantMessage, reason: string) {
    state = { ...state!, exhausted: true, failures: 0, sweep: false, probing: false };
    save();
    const next = state.fallback
      ? `${state.primary} once, then ${state.fallback} once`
      : `${state.primary} once`;
    // Pi does not auto-retry an error that reads "out of budget"; the original error is kept.
    return {
      message: {
        ...message,
        errorMessage: `Model fallback ${BUDGET} (${reason}); the next turn tries ${next}. Last error: ${message.errorMessage ?? "unknown"}`,
      },
    };
  }

  pi.on("session_start", (_event, ctx) => {
    if (!flagRead) {
      flagRead = true;
      const flag = pi.getFlag(FALLBACK_FLAG);
      setLayer("flag", typeof flag === "string" ? flag : undefined, ctx);
    }
    for (const problem of Object.values(problems)) if (problem) warnOnce(problem, ctx);
    restore(ctx);
    syncStatus(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    restore(ctx);
    syncStatus(ctx);
  });
  pi.on("model_select", (event, ctx) => {
    if (switching) return;
    // A restored model brings its branch's state; a model someone picked is a new primary.
    if (event.source === "restore") restore(ctx);
    else {
      state = undefined;
      pending = undefined;
    }
    syncStatus(ctx);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    // A run aborted before its retry leaves nothing to wait for.
    detach();
    pending = undefined;
    const key = selection(ctx);
    if (state && (!key || key !== inUse(state))) state = undefined;
    if (!key) return syncStatus(ctx);
    const map = mappings();
    if (!state) {
      if (map[key]) state = fresh(key);
      return syncStatus(ctx);
    }
    if (state.fallback && map[state.primary] !== state.fallback) {
      // The mapping changed or was removed: go back to the primary.
      const primary = state.primary;
      const problem = await select(ctx, primary, false);
      if (problem) warnOnce(`Cannot return to ${primary}: ${problem}`, ctx);
      state = problem ? undefined : fresh(primary);
      save();
    } else if (state.exhausted) {
      // One attempt per model, primary first, until one answers.
      const problem = state.fallback ? await select(ctx, state.primary, false) : undefined;
      if (problem) warnOnce(`Cannot return to ${state.primary}: ${problem}`, ctx);
      state = problem
        ? { ...state, exhausted: false, failures: 0, sweep: true }
        : { ...fresh(state.primary), sweep: true };
      save();
    } else if (onFallback(state) && clock() >= (state.since ?? 0) + intervalMs()) {
      const problem = await select(ctx, state.primary, false);
      state = { ...state, since: clock(), ...(problem ? {} : { probing: true }) };
      if (problem) warnOnce(`Cannot probe ${state.primary}: ${problem}`, ctx);
      save();
    }
    syncStatus(ctx);
  });
  // Pi awaits turn_start before reading the selected model for each request, including
  // native retries. By the context hook the physical model is already fixed.
  pi.on("turn_start", async (_event, ctx) => {
    if (!state || !ctx.model || ctx.signal?.aborted || selection(ctx) !== inUse(state)) return;
    const current = state;
    const mapped = mappings()[current.primary];
    if (!mapped && !current.fallback) return;
    const service = attemptService(pi);
    if (!service) return;
    const allowed = await admit(pi, service, ctx.model);
    if (ctx.signal?.aborted || state !== current || selection(ctx) !== inUse(current))
      return ctx.abort();
    if (allowed) return;
    if (onFallback(current)) return ctx.abort();
    const to = current.probing ? current.fallback : mapped;
    if (!to || mappings()[current.primary] !== to) return ctx.abort();
    try {
      if (await select(ctx, to, true, service)) return ctx.abort();
    } catch {
      return ctx.abort();
    }
    switchToFallback(current, to);
    syncStatus(ctx);
  });
  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error" && settleHook) {
      // Answered (by Pi's own retry, say): nothing to continue. Detach before the run settles,
      // because a settle handler at that point stops cache warming in compacted sessions.
      settleHook();
      settleHook = undefined;
      pending = undefined;
    }
    if (!state) return;
    const using = parseTarget(inUse(state));
    if (
      message.provider !== using.provider ||
      message.model !== using.model ||
      ctx.model?.provider !== using.provider ||
      ctx.model.id !== using.model
    )
      return;
    if (message.stopReason !== "error") {
      if (message.stopReason === "aborted") return;
      if (state.probing) {
        // The primary answered: it stays selected for later turns.
        state = fresh(state.primary);
        save();
      } else if (state.sweep || state.failures) {
        state = { ...state, failures: 0, sweep: false };
        save();
      }
      return syncStatus(ctx);
    }
    if (!eligible(message)) return;
    const mapped = mappings()[state.primary];
    if (!mapped && !state.fallback) return;
    const quota = quotaExhausted(message.errorMessage ?? "");
    const failures = state.failures + 1;
    let result: { message: AssistantMessage } | undefined;
    let action: "retry" | "switch" | "stop" = "retry";
    if (state.exhausted) result = exhaust(message, "already exhausted");
    else if (onFallback(state)) {
      if (state.sweep || quota || failures >= FALLBACK_ATTEMPTS)
        result = exhaust(message, `${state.fallback} failed`);
      else state = { ...state, failures };
    } else if (state.probing || state.sweep || quota || failures >= FALLBACK_ATTEMPTS) {
      // A failed probe returns to the fallback in use; otherwise switch to the current mapping.
      const to = (state.probing ? state.fallback : undefined) ?? mapped;
      const problem = to ? await select(ctx, to, true) : "no fallback configured";
      if (!to || problem) {
        warnOnce(`Not falling back from ${state.primary} to ${to}: ${problem}`, ctx);
        result = exhaust(message, `${to} ${problem}`);
      } else {
        switchToFallback(state, to);
        action = "switch";
      }
    } else state = { ...state, failures };
    if (result) action = "stop";
    pending = { timestamp: message.timestamp, action, failures: state.failures };
    // Only a run that continues needs the settle hook; a stopped run settles without it.
    if (action === "stop") detach();
    else arm();
    syncStatus(ctx);
    return result;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    detach();
    if (ctx.hasUI) ctx.ui.setStatus(FALLBACK_STATUS_KEY, undefined);
  });

  return {
    /** Replace one configuration layer (`global` or `home`) with validated mappings. */
    setFallbacks(layer: "global" | "home", fallbacks: Record<string, string> | undefined) {
      layers[layer] = fallbacks;
    },
    status,
    view,
    state: () => state,
    /** Whether a boundary hook is attached, for tests of cache warming. */
    hooked: () => !!settleHook || !!contextHook,
  };
}
