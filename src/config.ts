import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export interface Target {
  provider: string;
  model: string;
  effort: ModelThinkingLevel;
}
export interface Config {
  version: 1;
  chains: Record<string, Target[]>;
  /** Minutes a chain stays on a later step before it tries step 1 again. Defaults to 60. */
  probeIntervalMinutes?: number;
  /**
   * Fallbacks for real models: `provider/model:effort` of the selected model to the
   * `provider/model:effort` it switches to. An empty value means no fallback.
   */
  fallbacks?: Record<string, string>;
}
export const DEFAULT_PROBE_INTERVAL_MINUTES = 60;
const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Unknown model-chain configuration field");
}
const exact = (text: string) => !!text && !/[\s*?[\]{}]/.test(text);
/**
 * Parse `provider/model:effort`. The provider ends at the first `/`; the effort follows the last
 * `:`, so model IDs that contain `/` or `:` still work.
 */
export function parseTarget(spec: string): Target {
  const slash = spec.indexOf("/");
  const colon = spec.lastIndexOf(":");
  const provider = spec.slice(0, slash);
  const model = spec.slice(slash + 1, colon);
  const effort = spec.slice(colon + 1);
  if (slash < 1 || colon <= slash + 1 || !exact(provider) || !exact(model) || !levels.has(effort))
    throw new Error(`Expected provider/model:effort, got ${JSON.stringify(spec)}`);
  return { provider, model, effort: effort as ModelThinkingLevel };
}
/** Validate one fallback mapping and return its canonical key and value ("" disables it). */
function fallbackEntry(from: string, to: unknown): [string, string] {
  if (typeof to !== "string") throw new Error(`Fallback for ${from} must be a string`);
  const source = parseTarget(from);
  if (source.provider === "chain") throw new Error(`Fallbacks apply to real models, not ${from}`);
  if (!to.trim()) return [identity(source), ""];
  const target = parseTarget(to.trim());
  if (target.provider === "chain") throw new Error(`Fallback target must be a real model: ${to}`);
  if (identity(target) === identity(source)) throw new Error(`${from} cannot fall back to itself`);
  return [identity(source), identity(target)];
}
function parseFallbacks(value: unknown): Record<string, string> {
  if (!object(value)) throw new Error("fallbacks must be an object of provider/model:effort keys");
  const result: Record<string, string> = Object.create(null);
  for (const [from, to] of Object.entries(value)) {
    const [key, target] = fallbackEntry(from, to);
    if (Object.hasOwn(result, key)) throw new Error(`Duplicate fallback for ${key}`);
    result[key] = target;
  }
  return result;
}
/**
 * Parse the per-process fallback list from `PI_MODEL_CHAIN_FALLBACKS` or `--model-fallback`:
 * comma-separated `from=to` pairs, where an empty `to` disables that mapping.
 */
export function parseFallbackList(text: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const pair of text.split(",")) {
    if (!pair.trim()) continue;
    const equals = pair.indexOf("=");
    if (equals < 0) throw new Error(`Expected from=to, got ${JSON.stringify(pair.trim())}`);
    const [key, target] = fallbackEntry(pair.slice(0, equals).trim(), pair.slice(equals + 1));
    result[key] = target;
  }
  return result;
}
/** A per-project `.pi/model-chain.json`: fallbacks only, with an optional `version: 1`. */
export function parseHomeConfig(value: unknown): Config {
  if (!object(value) || (value.version !== undefined && value.version !== 1))
    throw new Error("Expected an object with fallbacks (and optionally version 1)");
  keys(value, ["version", "fallbacks"]);
  return { version: 1, chains: Object.create(null), fallbacks: parseFallbacks(value.fallbacks) };
}
export function parseConfig(value: unknown): Config {
  if (
    !object(value) ||
    value.version !== 1 ||
    !(object(value.chains) || (value.chains === undefined && value.fallbacks !== undefined))
  )
    throw new Error("Expected model-chain version 1 and named chains");
  keys(value, ["version", "chains", "probeIntervalMinutes", "fallbacks"]);
  const interval = value.probeIntervalMinutes;
  if (interval !== undefined && (!Number.isSafeInteger(interval) || (interval as number) < 0))
    throw new Error("probeIntervalMinutes must be a whole number of minutes, 0 or more");
  const chains: Record<string, Target[]> = Object.create(null);
  for (const [name, entries] of Object.entries(value.chains ?? {})) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || !Array.isArray(entries) || !entries.length)
      throw new Error(`Invalid or empty chain: ${name}`);
    const seen = new Set<string>();
    chains[name] = entries.map((entry) => {
      if (!object(entry)) throw new Error(`Invalid target in ${name}`);
      keys(entry, ["provider", "model", "effort"]);
      if (
        typeof entry.provider !== "string" ||
        !entry.provider.trim() ||
        typeof entry.model !== "string" ||
        !entry.model.trim() ||
        typeof entry.effort !== "string" ||
        !levels.has(entry.effort)
      )
        throw new Error(`Expected exact provider/model/effort in ${name}`);
      if (/[\s*?[\]{}]/.test(entry.provider) || /[\s*?[\]{}]/.test(entry.model))
        throw new Error(`Targets must be exact, not patterns: ${name}`);
      const target: Target = {
        provider: entry.provider,
        model: entry.model,
        effort: entry.effort as ModelThinkingLevel,
      };
      const id = JSON.stringify([target.provider, target.model, target.effort]);
      if (seen.has(id)) throw new Error(`Duplicate target in ${name}`);
      seen.add(id);
      return { provider: target.provider, model: target.model, effort: target.effort };
    });
  }
  const fallbacks = value.fallbacks === undefined ? undefined : parseFallbacks(value.fallbacks);
  if (!Object.keys(chains).length && !Object.keys(fallbacks ?? {}).length)
    throw new Error("At least one named chain or fallback is required");
  return {
    version: 1,
    chains,
    ...(interval === undefined ? {} : { probeIntervalMinutes: interval as number }),
    ...(fallbacks === undefined ? {} : { fallbacks }),
  };
}
export function fingerprint(targets: Target[]): string {
  return createHash("sha256").update(JSON.stringify(targets)).digest("hex");
}
export const identity = (target: Target) => `${target.provider}/${target.model}:${target.effort}`;
