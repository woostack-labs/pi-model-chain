import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Target } from "./config.ts";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

/**
 * Compaction settings for one chain step: the step's `compaction.modelOverrides` entry, then the
 * `chain/<name>` entry, then Pi's ordinary compaction settings and defaults, resolved per key.
 * `settings` is Pi's merged view, so project settings already win over global ones per key.
 */
export function stepCompaction(
  settings: Settings,
  step: Pick<Target, "provider" | "model">,
  chain: string,
): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } {
  const compaction = settings.compaction;
  const entries = [
    compaction?.modelOverrides?.[`${step.provider}/${step.model}`],
    compaction?.modelOverrides?.[`chain/${chain}`],
    compaction,
  ];
  const pick = (field: "reserveTokens" | "keepRecentTokens") =>
    entries.map((entry) => entry?.[field]).find((value) => value !== undefined) ??
    DEFAULT_COMPACTION_SETTINGS[field];
  return {
    enabled: compaction?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled,
    reserveTokens: pick("reserveTokens"),
    keepRecentTokens: pick("keepRecentTokens"),
  };
}
