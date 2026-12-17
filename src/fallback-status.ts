import { parseTarget } from "./config.ts";
import { FALLBACK_ATTEMPTS, type FallbackView } from "./fallback.ts";

const short = (spec: string) => {
  const target = parseTarget(spec);
  return `${target.provider}/${target.model} ${target.effort}`;
};
const minutes = (at: number, now: number) => Math.max(0, Math.ceil((at - now) / 60_000));

/** Footer text while a fallback is in force or retrying; undefined on a healthy primary. */
export function formatFallbackFooter(view: FallbackView, now: number): string | undefined {
  const s = view.state;
  if (!s) return undefined;
  const retry = s.failures ? `retry ${s.failures}/${FALLBACK_ATTEMPTS - 1}` : "";
  if (s.exhausted) return `${short(s.fallback ?? s.primary)} (fallback exhausted)`;
  if (s.probing) return `${short(s.primary)} (probing primary)`;
  if (s.fallback) {
    const parts = [
      `fallback for ${short(s.primary)}`,
      ...(view.nextProbe === undefined ? [] : [`probe in ${minutes(view.nextProbe, now)} min`]),
      ...(retry ? [retry] : []),
    ];
    return `${short(s.fallback)} (${parts.join(" · ")})`;
  }
  return retry ? `${short(s.primary)} (${retry})` : undefined;
}

/** Plain status lines: the primary, the fallback in use or mapped, and the next probe. */
export function formatFallbackStatus(
  view: FallbackView,
  now: number,
  probeIntervalMinutes: number,
): string[] {
  const s = view.state;
  const lines = [`Model fallback: ${view.primary} → ${view.fallback ?? "none"}`];
  if (s?.exhausted)
    lines.push(
      "Exhausted: both models failed. The next turn tries the primary once, then the fallback once.",
    );
  else if (s?.probing) lines.push("Probing the primary with one attempt.");
  else if (s?.fallback) {
    lines.push(`On the fallback ${s.fallback}.`);
    if (view.nextProbe !== undefined) {
      const wait = minutes(view.nextProbe, now);
      lines.push(
        wait > 0
          ? `Next probe of the primary: the first turn after ${wait} min.`
          : "Next probe of the primary: the next turn.",
      );
    }
  } else lines.push("On the primary.");
  if (s?.failures)
    lines.push(`${s.failures} of ${FALLBACK_ATTEMPTS} attempts failed on this model.`);
  lines.push(
    `An outage gets ${FALLBACK_ATTEMPTS} attempts per model; a quota or usage limit switches at once. On the fallback, each user turn after ${probeIntervalMinutes} min tries the primary once.`,
  );
  return lines;
}
