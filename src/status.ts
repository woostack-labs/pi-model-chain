import { DEFAULT_PROBE_INTERVAL_MINUTES, identity, type Target } from "./config.ts";

export const RETRIES = 2;

/** Branch-local routing state for one chain, as persisted in `model-chain.state.v1` entries. */
export interface ChainState {
  index: number;
  failures: number;
  exhausted: boolean;
  skipped: { target: string; reason: string }[];
  /** When the chain last moved to a later step or probed step 1, in epoch milliseconds. */
  since?: number;
  /** The request in flight is a one-attempt probe of step 1. */
  probing?: boolean;
}
export interface ChainView {
  name: string;
  targets: readonly Target[];
  /** Undefined until the chain routes a request on this branch. */
  state?: ChainState;
  /** The chain's targets changed since its state was saved; its next turn starts at step 1. */
  changed?: boolean;
  /** The session currently has `chain/<name>` selected. */
  active?: boolean;
  /** When a chain on a later step next tries step 1, in epoch milliseconds. */
  nextProbe?: number;
}

export type StepMark = "active" | "done" | "skipped" | "pending" | "exhausted";
/** How each step of a chain reads on this branch. */
export function stepMarks(view: ChainView): StepMark[] {
  const state = view.changed ? undefined : view.state;
  const skipped = new Set(state?.skipped.map((item) => item.target));
  return view.targets.map((target, index) => {
    if (!state) return index === 0 ? "active" : "pending";
    if (index === state.index) return state.exhausted ? "exhausted" : "active";
    if (skipped.has(identity(target))) return "skipped";
    return index < state.index ? "done" : "pending";
  });
}

/** Short badges for list rows and status headers. */
export function badges(view: ChainView): string[] {
  const state = view.changed ? undefined : view.state;
  return [
    ...(view.active ? ["selected"] : []),
    ...(view.changed ? ["changed · restarts at step 1"] : []),
    ...(state?.exhausted ? ["exhausted · next turn tries each step"] : []),
    ...(state && !state.exhausted && state.failures
      ? [`retry ${Math.min(state.failures, RETRIES)}/${RETRIES}`]
      : []),
    ...(state?.skipped.length ? [`${state.skipped.length} skipped`] : []),
    ...(state && !state.exhausted && state.index > 0 ? [`on step ${state.index + 1}`] : []),
    ...(!view.changed && (!state || (!state.exhausted && !state.failures && !state.index))
      ? ["ready"]
      : []),
  ];
}

const glyph: Record<StepMark, string> = {
  active: "▶",
  done: "✗",
  skipped: "↷",
  pending: "·",
  exhausted: "■",
};

/** Compact footer status showing the active target model and chain state. */
export function formatFooterStatus(view: ChainView): string {
  if (view.changed) return `Chain-${view.name} (changed · restarts at step 1)`;
  const index = view.state?.index ?? 0;
  const target = view.targets[index] ?? view.targets[0];
  if (!target) return `Chain-${view.name}`;
  const base = `${target.provider}/${target.model} Chain-${view.name} ${target.effort}`;
  if (view.state?.exhausted) return `${base} (exhausted)`;
  if (view.state?.probing) {
    const first = view.targets[0];
    return `${first.provider}/${first.model} Chain-${view.name} ${first.effort} (probing step 1)`;
  }
  const parts: string[] = [];
  if (view.state && view.state.index > 0)
    parts.push(`${view.state.index + 1}/${view.targets.length}`);
  if (view.state && view.state.failures > 0)
    parts.push(`retry ${Math.min(view.state.failures, RETRIES)}/${RETRIES}`);
  return parts.length ? `${base} (${parts.join(" · ")})` : base;
}

/** Plain, readable status text shared by the UI notification and headless output. */
export function formatStatus(input: {
  view?: ChainView;
  chains: readonly string[];
  problem?: string;
  warning?: string;
  /** Current time for the next-probe estimate, in epoch milliseconds. */
  now?: number;
  probeIntervalMinutes?: number;
  /** Real-model fallback status lines, shown when no chain is selected. */
  fallback?: readonly string[];
}): string[] {
  const { view, chains, problem, warning } = input;
  const interval = input.probeIntervalMinutes ?? DEFAULT_PROBE_INTERVAL_MINUTES;
  const lines: string[] = [];
  if (!view && input.fallback?.length) lines.push(...input.fallback);
  else if (!view) {
    lines.push(
      chains.length
        ? `No chain selected. Configured: ${chains.map((name) => `chain/${name}`).join(", ")}.`
        : "No chains configured. Open /chain to create one.",
      "Select a chain in /model or /chain.",
    );
  } else {
    lines.push(`Chain ${view.name} (chain/${view.name}) · ${badges(view).join(" · ")}`);
    const marks = stepMarks(view);
    view.targets.forEach((target, index) => {
      const mark = marks[index];
      const note =
        mark === "active" && view.state && !view.changed && view.state.failures
          ? `  active · ${Math.min(view.state.failures, RETRIES)} of ${RETRIES} retries used`
          : mark === "active"
            ? "  active"
            : mark === "exhausted"
              ? "  exhausted"
              : mark === "done"
                ? "  failed over"
                : mark === "skipped"
                  ? "  skipped"
                  : "";
      lines.push(`  ${glyph[mark]} ${index + 1}. ${identity(target)}${note}`);
    });
    for (const item of view.changed ? [] : (view.state?.skipped ?? []))
      lines.push(`  Skipped ${item.target}: ${item.reason}`);
    const state = view.changed ? undefined : view.state;
    const index = state?.index ?? 0;
    lines.push(
      `Current step: ${index + 1} of ${view.targets.length} (${identity(view.targets[index] ?? view.targets[0])}).`,
    );
    if (state?.exhausted)
      lines.push(
        "Exhausted: every step failed. The next turn tries each step once, in order, from step 1.",
      );
    else if (view.nextProbe !== undefined) {
      const wait = view.nextProbe - (input.now ?? Date.now());
      lines.push(
        wait > 0
          ? `Next probe of step 1: the first turn after ${Math.ceil(wait / 60_000)} min.`
          : "Next probe of step 1: the next turn.",
      );
    }
    lines.push(
      `Each target gets 1 attempt + ${RETRIES} retries for eligible failures. A later step tries step 1 once every ${interval} min. Reset with /chain-reset when idle.`,
    );
  }
  if (problem) lines.push(`Problem: ${problem}`);
  if (warning) lines.push(`Warning: ${warning}`);
  lines.push(
    "Note: failed requests can incur costs, and their usage may be unknown. Switching targets can lose caches or trigger compaction.",
  );
  return lines;
}
