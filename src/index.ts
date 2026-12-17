import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installChain } from "./chain.ts";
import { parseHomeConfig, type Config } from "./config.ts";
import { installFallback } from "./fallback.ts";
import { reloadOnChange } from "./reload.ts";
import { emptyConfig, readConfigFile } from "./store.ts";

export default async function modelChain(pi: ExtensionAPI) {
  const path = join(getAgentDir(), "model-chain.json");
  let config: Config;
  try {
    // A missing file means no chains yet; /chain can create the first one.
    ({ config } = await readConfigFile(path));
  } catch (error) {
    throw new Error(`Cannot load ${path}: ${String(error)}`);
  }
  let current = config;
  const fallback = installFallback(pi, {
    probeIntervalMinutes: () => current.probeIntervalMinutes,
  });
  fallback.setFallbacks("global", config.fallbacks);
  const chain = installChain(pi, config, { path, fallbackStatus: fallback.status });
  // Hand edits to the file reach a running Pi without a restart.
  reloadOnChange(pi, path, {
    current: chain.current,
    apply(next) {
      chain.apply(next);
      current = next;
      fallback.setFallbacks("global", next.fallbacks);
    },
  });
  // A trusted project's `.pi/model-chain.json` overrides fallbacks key by key, also live.
  let home = emptyConfig();
  reloadOnChange(
    pi,
    (ctx) => (ctx.isProjectTrusted() ? join(ctx.cwd, ".pi", "model-chain.json") : undefined),
    {
      current: () => home,
      apply(next) {
        home = next;
        fallback.setFallbacks("home", next.fallbacks);
      },
    },
    { parse: parseHomeConfig },
  );
}
