import { setTimeout as delay } from "node:timers/promises";
import {
  getSupportedThinkingLevels,
  isContextOverflow,
  isRecoverableLength,
  isRetryableAssistantError,
  retryDelayMs,
  type AssistantMessage,
  type Model,
  type Message,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readCatalog } from "./catalog.ts";
import { stepReserveTokens } from "./compaction.ts";
import { DEFAULT_PROBE_INTERVAL_MINUTES, fingerprint, identity, type Config } from "./config.ts";
import { createChainManager, type ManagerDeps } from "./manager.ts";
import { formatFooterStatus, formatStatus, RETRIES, type ChainView } from "./status.ts";
import { readConfigFile, writeConfigFile } from "./store.ts";

const ENTRY = "model-chain.state.v1";
const STATUS_KEY = "model-chain";
interface State {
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
const EXHAUSTED = "Model chain exhausted; the next turn tries each step once";
function eligible(message: AssistantMessage): boolean {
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
  if (
    /insufficient_quota|quota (?:exceeded|exhausted)|exhausted quota|out of (?:budget|credits)|(?:insufficient|exhausted) credits|credits exhausted|credit balance|payment required|billing|usage.limit|usage limit|available balance|GoUsageLimitError|FreeUsageLimitError/i.test(
      error,
    )
  )
    return true;
  if (/\b400\b|invalid.request/i.test(error)) return false;
  return (
    transient ||
    isRetryableAssistantError(message) ||
    /connection reset|socket hang up|premature close|interrupted stream|network error/i.test(error)
  );
}
function hasImages(messages: readonly Message[]): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((block) => block.type === "image"),
  );
}

export interface ChainOptions {
  /** Config file the /chain manager reads and writes; without it the manager is read-only. */
  path?: string;
  /** Clock for probe timing, in epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

export function installChain(pi: ExtensionAPI, initial: Config, options: ChainOptions = {}) {
  let config = initial;
  const clock = options.now ?? Date.now;
  const probeMinutes = () => config.probeIntervalMinutes ?? DEFAULT_PROBE_INTERVAL_MINUTES;
  /** When a chain on a later step next tries step 1; undefined on step 1 or when exhausted. */
  const nextProbe = (state: State) =>
    state.index > 0 && !state.exhausted ? (state.since ?? 0) + probeMinutes() * 60_000 : undefined;
  /** Record when the chain moves to another step, which restarts the probe interval. */
  const moved = (before: State, after: State): State =>
    after.index === before.index
      ? after
      : { ...after, since: after.index > 0 ? clock() : undefined };
  const chainForModel = (model: ExtensionContext["model"]) =>
    model?.provider === "chain" && config.chains[model.id] ? model.id : undefined;
  const selected = (ctx: ExtensionContext) => chainForModel(ctx.model);
  function syncStatus(ctx: ExtensionContext, override?: { chain?: string; state?: State }) {
    if (!ctx.hasUI) return;
    const chain = override && "chain" in override ? override.chain : selected(ctx);
    if (!chain || !Object.hasOwn(config.chains, chain)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const current: ChainView = override?.state
      ? { name: chain, targets: config.chains[chain], state: override.state, active: true }
      : view(ctx, chain);
    ctx.ui.setStatus(STATUS_KEY, formatFooterStatus(current));
  }
  const fresh = (chain: string): State => ({
    version: 1,
    chain,
    fingerprint: fingerprint(config.chains[chain]),
    index: 0,
    target: identity(config.chains[chain][0]),
    failures: 0,
    exhausted: false,
    pendingDelay: false,
    skipped: [],
  });
  const persisted = (ctx: ExtensionContext, chain: string) => {
    const entry = ctx.sessionManager
      .getBranch()
      .findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === ENTRY &&
          (entry.data as Partial<State> | undefined)?.chain === chain,
      );
    return entry?.type === "custom" ? (entry.data as State) : undefined;
  };
  /** The branch's saved state for the chain was made for different steps than it has now. */
  function stale(ctx: ExtensionContext, chain: string): boolean {
    const state = persisted(ctx, chain);
    return (
      !!state &&
      (state.fingerprint !== fingerprint(config.chains[chain]) ||
        !config.chains[chain][state.index] ||
        state.target !== identity(config.chains[chain][state.index]))
    );
  }
  /** Read the branch's state; state saved for other steps reads as fresh unless `allowMismatch`. */
  function read(ctx: ExtensionContext, chain: string, allowMismatch = false): State {
    const state = persisted(ctx, chain);
    if (!state) return fresh(chain);
    if (
      state.version !== 1 ||
      !Number.isInteger(state.index) ||
      state.index < 0 ||
      !Number.isInteger(state.failures) ||
      state.failures < 0 ||
      state.failures > RETRIES + 1 ||
      typeof state.exhausted !== "boolean" ||
      typeof state.pendingDelay !== "boolean" ||
      !Array.isArray(state.skipped) ||
      (state.since !== undefined && !Number.isFinite(state.since)) ||
      (state.probing !== undefined && typeof state.probing !== "boolean") ||
      (state.probeFailed !== undefined && typeof state.probeFailed !== "boolean") ||
      (state.sweep !== undefined && typeof state.sweep !== "boolean") ||
      (state.probeTurn !== undefined && typeof state.probeTurn !== "string")
    )
      throw new Error("Invalid persisted chain state; manual reset required");
    // Never reinterpret an old step index against new steps: a changed chain starts again.
    if (!allowMismatch && stale(ctx, chain)) return fresh(chain);
    return state;
  }
  const save = (state: State) => pi.appendEntry(ENTRY, state);
  function providerRetryWarning(): string | undefined {
    const providerRetries = pi.getSettings().retry?.provider?.maxRetries ?? 0;
    if (providerRetries <= 0) return undefined;
    return `retry.provider.maxRetries is ${providerRetries}; provider-level retries run inside each attempt before chain failover. Set retry.provider.maxRetries to 0 for exact per-target retry budgets.`;
  }
  function validate(ctx: ExtensionContext, chain: string) {
    for (const target of config.chains[chain]) {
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
  function available(
    ctx: ExtensionContext,
    chain: string,
    state: State,
    messages: readonly Message[],
    activeOnly = false,
  ): { state: State; model?: Model<string> } {
    const targets = config.chains[chain];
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
  const registered = new Set<string>();
  /** Register the configured chains as `chain/<name>` models, removing chains that no longer exist. */
  function apply(next: Config) {
    config = next;
    for (const chain of registered)
      if (!Object.hasOwn(config.chains, chain)) {
        pi.unregisterVirtualModel("chain", chain);
        registered.delete(chain);
      }
    for (const chain of Object.keys(config.chains)) {
      register(chain);
      registered.add(chain);
    }
    syncBoundaryHooks(activeModel);
  }
  function register(chain: string) {
    pi.registerVirtualModel({
      provider: "chain",
      id: chain,
      name: `Chain: ${chain}`,
      input: ["text", "image"],
      async route(request, ctx) {
        syncBoundaryHooks(ctx.model);
        const targets = config.chains[chain];
        if (!targets) throw new Error(`Chain ${chain} is no longer configured`);
        validate(ctx, chain);
        if (request.reason !== "direct" && stale(ctx, chain)) {
          // The saved state is replaced by the fresh state this request saves below.
          const notice = `Chain ${chain} changed; reset to step 1`;
          pi.appendEntry("model-chain.warning", { chain, warning: notice });
          if (ctx.hasUI) ctx.ui.notify(notice, "info");
          else console.warn(notice);
        }
        let state = read(ctx, chain);
        if (state.exhausted) {
          // The next turn after exhaustion tries each step once, in order, from step 1.
          if (request.reason !== "user") throw new Error(EXHAUSTED);
          state = {
            ...fresh(chain),
            sweep: true,
            lastEntryId: state.lastEntryId,
            warnedCapabilities: state.warnedCapabilities,
            warnedProviderRetries: state.warnedProviderRetries,
          };
        }
        // Each routed request decides afresh whether it is a probe.
        if (request.reason !== "direct" && (state.probing || state.probeFailed))
          state = { ...state, probing: false, probeFailed: false };
        const previous = state;
        // Native retry counters can carry across targets or restart after a quota
        // continuation. The persisted physical-target budget is authoritative.
        if (request.reason !== "direct" && state.failures >= RETRIES + 1) {
          if (state.index + 1 === targets.length) {
            const exhausted = { ...state, exhausted: true, pendingDelay: false };
            save(exhausted);
            syncStatus(ctx, { chain, state: exhausted });
            throw new Error(EXHAUSTED);
          }
          state = {
            ...state,
            index: state.index + 1,
            target: identity(targets[state.index + 1]),
            failures: 0,
          };
        }
        if (request.reason === "retry" && request.failed) {
          const message = request.failed.message;
          const model = ctx.modelRegistry.find(message.provider, message.model);
          if (
            !eligible(message) &&
            !isContextOverflow(message, model?.contextWindow) &&
            !isRecoverableLength(message, model?.maxTokens ?? 0)
          )
            throw new Error("Model chain stopped: failed response is not eligible for recovery");
        }
        if (request.reason !== "direct" && state.pendingDelay && request.reason !== "retry") {
          const retry = pi.getSettings().retry;
          await delay(
            retryDelayMs(
              {
                baseDelayMs: retry?.baseDelayMs ?? 2000,
                maxAgentDelayMs: retry?.maxAgentDelayMs ?? 60000,
              },
              Math.max(1, state.failures),
            ),
            undefined,
            { signal: request.signal },
          );
          // Scopes/auth may have changed while the cancellable wait ran.
          validate(ctx, chain);
        }
        request.signal?.throwIfAborted();
        // On a later step, a user turn tries step 1 once per probe interval: at most once per user
        // message, so tool-loop continuations and the request that hands a failed probe back to
        // this step never probe again in that turn. A failed probe spends none of this step's
        // retries.
        const probeAt = nextProbe(state);
        const turn = ctx.sessionManager
          .getBranch()
          .findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
        if (
          (request.reason === "user" || request.reason === "continuation") &&
          probeAt !== undefined &&
          clock() >= probeAt &&
          turn !== undefined &&
          turn !== state.probeTurn &&
          !previous.pendingDelay &&
          !state.sweep &&
          state.failures === 0
        ) {
          const probe = available(
            ctx,
            chain,
            { ...state, index: 0, failures: 0, skipped: [] },
            request.messages,
            true,
          );
          state = { ...state, since: clock(), probeTurn: turn };
          if (probe.model) {
            const next = { ...state, probing: true, pendingDelay: false };
            save(next);
            syncStatus(ctx, { chain, state: next });
            return { model: probe.model, thinkingLevel: targets[0].effort };
          }
        }
        const result = available(ctx, chain, state, request.messages, request.reason === "direct");
        state = result.state;
        if (!result.model) {
          if (request.reason !== "direct") {
            const exhausted = {
              ...state,
              index: previous.index,
              target: previous.target,
              failures: previous.failures,
              pendingDelay: false,
            };
            save(exhausted);
            syncStatus(ctx, { chain, state: exhausted });
          }
          throw new Error("No available authorized chain targets; /chain-reset required");
        }
        if (request.reason !== "direct") {
          const capabilities = targets
            .map((target) => ctx.modelRegistry.find(target.provider, target.model))
            .filter((model) => !!model)
            .map((model) => `${model.contextWindow}:${model.input.join(",")}`);
          if (!state.warnedCapabilities && new Set(capabilities).size > 1) {
            const warning =
              "Chain targets differ in context/image capabilities. Native compaction may run; image-incompatible targets are skipped, not converted.";
            pi.appendEntry("model-chain.warning", { chain, warning });
            if (ctx.hasUI) ctx.ui.notify(warning, "warning");
            state = { ...state, warnedCapabilities: true };
          }
          const retryWarning = providerRetryWarning();
          if (!state.warnedProviderRetries && retryWarning) {
            pi.appendEntry("model-chain.warning", { chain, warning: retryWarning });
            if (ctx.hasUI) ctx.ui.notify(retryWarning, "warning");
            state = { ...state, warnedProviderRetries: true };
          }
          const next = moved(previous, { ...state, pendingDelay: false });
          save(next);
          syncStatus(ctx, { chain, state: next });
        }
        return { model: result.model, thinkingLevel: targets[state.index].effort };
      },
    });
  }
  // Pi re-projects the session context after every turn_end/agent_before_settle dispatch
  // whenever any handler is registered, which invalidates idle cache warming in compacted
  // sessions. Register them only while a configured chain model is selected.
  let boundaryHooks: (() => void)[] | undefined;
  let activeModel: ExtensionContext["model"];
  function syncBoundaryHooks(model: ExtensionContext["model"]) {
    activeModel = model;
    if (chainForModel(model)) boundaryHooks ??= attachBoundaryHooks();
    else {
      for (const unsubscribe of boundaryHooks ?? []) unsubscribe();
      boundaryHooks = undefined;
    }
  }
  function attachBoundaryHooks() {
    return [
      pi.on("turn_end", (event, ctx) => {
        const chain = selected(ctx);
        if (!chain || event.message.role !== "assistant") return;
        const state = read(ctx, chain);
        const target = config.chains[chain][state.probing ? 0 : state.index];
        if (
          event.message.provider !== target.provider ||
          event.message.model !== target.model ||
          state.lastEntryId === event.messageEntryId
        )
          return;
        const recover = eligible(event.message);
        const model = ctx.modelRegistry.find(target.provider, target.model);
        const successful =
          event.message.stopReason !== "error" &&
          event.message.stopReason !== "aborted" &&
          !isRecoverableLength(event.message, model?.maxTokens ?? 0);
        const retry = pi.getSettings().retry;
        const nativeRetry = retry?.enabled !== false && (retry?.maxRetries ?? 3) > 0;
        const nextState: State = state.sweep
          ? // One attempt per step: an eligible failure spends the step's whole budget, so the
            // next routed request moves on at once without backoff.
            {
              ...state,
              failures: recover ? RETRIES + 1 : successful ? 0 : state.failures,
              pendingDelay: false,
              sweep: recover,
              lastEntryId: event.messageEntryId,
            }
          : !state.probing
            ? {
                ...state,
                failures: recover ? state.failures + 1 : successful ? 0 : state.failures,
                pendingDelay:
                  recover && (!isRetryableAssistantError(event.message) || !nativeRetry),
                lastEntryId: event.messageEntryId,
              }
            : successful
              ? // A successful probe returns the chain to step 1 for later turns.
                {
                  ...state,
                  index: 0,
                  target: identity(target),
                  failures: 0,
                  skipped: [],
                  since: undefined,
                  probing: false,
                  pendingDelay: false,
                  lastEntryId: event.messageEntryId,
                }
              : // A failed probe keeps the current step and its retry budget.
                {
                  ...state,
                  probing: false,
                  probeFailed: recover,
                  pendingDelay: false,
                  lastEntryId: event.messageEntryId,
                };
        syncStatus(ctx, { chain, state: nextState });
        return {
          entries: [
            ...event.entries,
            // Commit omission at the turn boundary too: queued user work can run before
            // final settlement. Never project a failed draft or its partial tool calls.
            ...(recover
              ? [
                  {
                    type: "context_edit" as const,
                    targetId: event.messageEntryId,
                    replacement: null,
                  },
                ]
              : []),
            {
              type: "custom",
              customType: ENTRY,
              data: nextState,
            },
          ],
        };
      }),
      pi.on("agent_before_settle", async (event, ctx) => {
        const chain = selected(ctx);
        if (!chain) return;
        const state = read(ctx, chain);
        if (state.exhausted) return;
        const last = ctx.sessionManager
          .getBranch()
          .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
        if (
          last?.type !== "message" ||
          last.message.role !== "assistant" ||
          state.lastEntryId !== last.id ||
          !eligible(last.message)
        )
          return;
        validate(ctx, chain);
        if (state.probeFailed) {
          // Native retry did not pick up the failed probe: continue on the current step now.
          const next = { ...state, pendingDelay: false };
          syncStatus(ctx, { chain, state: next });
          return {
            entries: [...event.entries, { type: "custom", customType: ENTRY, data: next }],
            continue: true,
          };
        }
        const exhaustedTarget = state.failures >= RETRIES + 1;
        let next = {
          ...state,
          index: state.index + (exhaustedTarget ? 1 : 0),
          failures: exhaustedTarget ? 0 : state.failures,
          pendingDelay: !state.sweep,
        };
        const result = available(ctx, chain, next, event.context.llmMessages);
        next = moved(state, result.state);
        if (!result.model) {
          const exhausted: State = {
            ...next,
            index: state.index,
            target: state.target,
            failures: state.failures,
            exhausted: true,
            pendingDelay: false,
          };
          syncStatus(ctx, { chain, state: exhausted });
          return {
            entries: [
              ...event.entries,
              {
                type: "custom",
                customType: ENTRY,
                data: exhausted,
              },
            ],
          };
        }
        syncStatus(ctx, { chain, state: next });
        return {
          entries: [...event.entries, { type: "custom", customType: ENTRY, data: next }],
          continue: true,
        };
      }),
    ];
  }
  apply(initial);
  pi.on("session_start", (_event, ctx) => {
    syncBoundaryHooks(ctx.model);
    syncStatus(ctx);
  });
  pi.on("model_select", (event, ctx) => {
    syncBoundaryHooks(event.model);
    syncStatus(ctx, { chain: chainForModel(event.model) });
  });
  pi.on("session_tree", (_event, ctx) => {
    syncBoundaryHooks(ctx.model);
    syncStatus(ctx);
  });
  // Pi decides threshold compaction under a chain with the chain/<name> compaction settings and
  // the routed model's window. Cancel one that the routed step does not need by its own settings.
  pi.on("session_before_compact", (event, ctx) => {
    const chain = selected(ctx);
    if (event.reason !== "threshold" || !chain) return;
    let state: State;
    try {
      state = read(ctx, chain);
    } catch {
      return;
    }
    const step = config.chains[chain][state.probing ? 0 : state.index];
    const model = ctx.modelRegistry.find(step.provider, step.model);
    if (!model || !(model.contextWindow > 0)) return;
    const reserve = stepReserveTokens(pi.getSettings(), step, chain);
    if (event.preparation.tokensBefore <= model.contextWindow - reserve) return { cancel: true };
  });
  pi.on("session_shutdown", (_event, ctx) => {
    syncBoundaryHooks(undefined);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
  function view(ctx: ExtensionContext, chain: string): ChainView {
    let state: State | undefined;
    let changed = false;
    if (persisted(ctx, chain))
      try {
        state = read(ctx, chain, true);
        changed = stale(ctx, chain);
      } catch {
        changed = true;
      }
    return {
      name: chain,
      targets: config.chains[chain],
      state,
      changed,
      active: selected(ctx) === chain,
      nextProbe: state && !changed ? nextProbe(state) : undefined,
    };
  }
  function resetChain(ctx: ExtensionContext, chain: string) {
    validate(ctx, chain);
    const result = available(
      ctx,
      chain,
      fresh(chain),
      convertToLlm(ctx.sessionManager.buildSessionProjection().messages),
    );
    const state = moved(fresh(chain), result.state);
    save(state);
    if (selected(ctx) === chain) syncStatus(ctx, { chain, state });
    return state;
  }
  function problemFor(ctx: ExtensionContext, chain?: string) {
    try {
      if (chain) {
        validate(ctx, chain);
        read(ctx, chain);
      }
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  function report(ctx: ExtensionContext, chain?: string, problem = problemFor(ctx, chain)) {
    const current = chain ? view(ctx, chain) : undefined;
    const warning = providerRetryWarning();
    const content = formatStatus({
      view: current,
      chains: Object.keys(config.chains),
      problem,
      warning,
      now: clock(),
      probeIntervalMinutes: probeMinutes(),
    }).join("\n");
    if (ctx.hasUI) ctx.ui.notify(content, problem || warning ? "warning" : "info");
    else
      pi.sendMessage(
        {
          customType: "model-chain.status",
          content,
          display: true,
          details: {
            chain: chain ?? null,
            state: current?.state ?? null,
            nextProbe: current?.nextProbe ?? null,
            problem: problem ?? null,
            warning: warning ?? null,
          },
        },
        { triggerTurn: false },
      );
  }
  pi.registerCommand("chain-reset", {
    description: "Reset the selected model chain on this idle branch (no model call)",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) throw new Error("Chain reset requires an idle session");
      const chain = selected(ctx);
      if (!chain) throw new Error("Select a chain/<name> model first");
      resetChain(ctx, chain);
      report(ctx, chain);
    },
  });
  pi.registerCommand("chain-status", {
    description: "Show the selected chain's steps, retry budget and setup on this branch",
    handler: async (_args, ctx) => report(ctx, selected(ctx)),
  });
  pi.registerCommand("chain", {
    description: "Manage model chains: select, create, edit, reorder, reset or delete",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        report(ctx, selected(ctx));
        return;
      }
      const deps: ManagerDeps = {
        async read() {
          const file = options.path ? await readConfigFile(options.path) : { config };
          // Views show the file's chains with this branch's state for the registered ones.
          const views = Object.keys(file.config.chains).map((chain) =>
            Object.hasOwn(config.chains, chain) &&
            fingerprint(config.chains[chain]) === fingerprint(file.config.chains[chain])
              ? view(ctx, chain)
              : {
                  name: chain,
                  targets: file.config.chains[chain],
                  active: selected(ctx) === chain,
                },
          );
          return { ...file, views };
        },
        catalog: () => readCatalog(ctx),
        idle: () => ctx.isIdle(),
        async save(next, expected) {
          if (!options.path) throw new Error("No config file is available to save to");
          await writeConfigFile(options.path, next, expected);
          apply(next);
          syncStatus(ctx);
        },
        async activate(chain) {
          const model = ctx.modelRegistry.find("chain", chain);
          if (!model || !(await pi.setModel(model)))
            throw new Error(`Cannot select chain/${chain}; reload after editing the config file`);
        },
        reset: (chain) => {
          if (!Object.hasOwn(config.chains, chain))
            throw new Error(`Reload to pick up ${chain} from the config file`);
          resetChain(ctx, chain);
        },
      };
      const snapshot = await deps.read();
      await ctx.ui.custom<void>(
        (tui, theme, keys, done) =>
          createChainManager(
            deps,
            snapshot,
            theme,
            keys,
            () => tui.requestRender(),
            () => done(),
            () => Math.max(10, Math.floor(tui.terminal.rows * 0.9)),
          ),
        {
          overlay: true,
          overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
          blocked: { kind: "question", message: "Model chains" },
        },
      );
    },
  });
  return { apply, current: () => config };
}
