import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Target } from "./config.ts";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

/**
 * `reserveTokens` for one chain step: the step's `compaction.modelOverrides` entry, then the
 * `chain/<name>` entry, then Pi's ordinary compaction setting and default. `settings` is Pi's
 * merged view, so a project value already wins over a global one.
 */
export function stepReserveTokens(
  settings: Settings,
  step: Pick<Target, "provider" | "model">,
  chain: string,
): number {
  const compaction = settings.compaction;
  return (
    compaction?.modelOverrides?.[`${step.provider}/${step.model}`]?.reserveTokens ??
    compaction?.modelOverrides?.[`chain/${chain}`]?.reserveTokens ??
    compaction?.reserveTokens ??
    DEFAULT_COMPACTION_SETTINGS.reserveTokens
  );
}
