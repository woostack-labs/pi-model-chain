import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseConfig, type Config } from "./config.ts";
import { emptyConfig, serializeConfig } from "./store.ts";

export interface ReloadTarget {
  /** The config the chain models are registered from now. */
  current(): Config;
  /** Register the chains of a validated config, removing chains it no longer has. */
  apply(config: Config): void;
}

export interface ReloadOptions {
  /** Quiet period after a file event before the file is read. Defaults to 250 ms. */
  debounceMs?: number;
  /** How often the file's stat is checked as a fallback to file events. Defaults to 2000 ms. */
  pollMs?: number;
  /** Where warnings go; defaults to a UI notification, or stderr without a UI. */
  warn?: (message: string) => void;
  /** Validate the parsed file. Defaults to the global `model-chain.json` contract. */
  parse?: (value: unknown) => Config;
}

/**
 * Pick up hand edits to the config file in a running Pi. A directory watch (which survives
 * editors that replace the file) and a stat poll (which also sees edits behind a symlink)
 * trigger a re-read. A valid file re-registers the chains; while a run is in progress the new
 * config waits until the run settles, so a turn finishes on the definition it started with.
 * An invalid file keeps the last good config and warns once per distinct file content.
 */
export function reloadOnChange(
  pi: ExtensionAPI,
  file: string | ((ctx: ExtensionContext) => string | undefined),
  target: ReloadTarget,
  options: ReloadOptions = {},
) {
  // A function resolves the file per session; undefined there means no file to watch.
  let path = typeof file === "string" ? file : "";
  const parse = options.parse ?? parseConfig;
  const debounceMs = options.debounceMs ?? 250;
  const pollMs = options.pollMs ?? 2000;
  let ctx: ExtensionContext | undefined;
  const warn =
    options.warn ??
    ((message: string) => {
      if (ctx?.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(message);
    });
  let busy = false;
  let pending: Config | undefined;
  let signature: string | undefined;
  let badVersion: string | undefined;
  let watcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let queue: Promise<void> = Promise.resolve();
  let started = false;
  let closed = false;

  const fileSignature = () =>
    stat(path).then(
      (s) => `${s.ino}:${s.size}:${s.mtimeMs}`,
      (error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? "missing" : `error:${error.code}`,
    );
  const canonical = (config: Config) => serializeConfig(config);

  function install(next: Config) {
    try {
      target.apply(next);
    } catch (error) {
      warn(`Cannot apply ${basename(path)}: ${error instanceof Error ? error.message : error}`);
    }
  }
  function flush() {
    if (!pending || busy) return;
    const next = pending;
    pending = undefined;
    if (canonical(next) !== canonical(target.current())) install(next);
  }
  async function read() {
    signature = await fileSignature();
    let raw: string | undefined;
    let next: Config;
    try {
      raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      next = raw === undefined ? emptyConfig() : parse(JSON.parse(raw));
    } catch (error) {
      const version = raw ?? `unreadable:${signature}`;
      if (version !== badVersion) {
        badVersion = version;
        warn(
          `Ignoring invalid ${basename(path)}; the last valid chains stay in use: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
      return;
    }
    badVersion = undefined;
    if (canonical(next) === canonical(pending ?? target.current())) return;
    pending = next;
    flush();
  }
  /** Serialize re-reads so an older read never lands after a newer one. */
  const enqueue = (work: () => Promise<void>) =>
    (queue = queue.then(work).catch((error) => warn(`Cannot reload ${basename(path)}: ${error}`)));
  /** Re-read the file if its stat changed since the last read. */
  const check = () =>
    enqueue(async () => {
      if (!closed && (await fileSignature()) !== signature) await read();
    });
  function arm() {
    if (watcher || closed) return;
    try {
      watcher = watch(dirname(path), { persistent: false }, (_event, name) => {
        if (name && name.toString() !== basename(path)) return;
        clearTimeout(debounce);
        debounce = setTimeout(
          () =>
            void enqueue(async () => {
              if (!closed) await read();
            }),
          debounceMs,
        );
        debounce.unref?.();
      });
      // A failed watch (for example a removed directory) is re-armed by the next poll.
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      watcher = undefined;
    }
  }
  function start() {
    if (started || closed) return queue;
    started = true;
    // Catch edits made since the extension loaded the file; an unchanged file is a no-op.
    const first = enqueue(read);
    arm();
    poll = setInterval(() => {
      arm();
      void check();
    }, pollMs);
    poll.unref?.();
    return first;
  }
  function close() {
    closed = true;
    clearTimeout(debounce);
    clearInterval(poll);
    watcher?.close();
    watcher = undefined;
  }

  // The first read finishes before the session starts, so its first turn sees the file.
  pi.on("session_start", async (_event, context) => {
    ctx = context;
    if (typeof file === "function" && !started) {
      const resolved = file(context);
      if (resolved === undefined) return;
      path = resolved;
    }
    await start();
  });
  // A new run starts only after the previous one settled: catch up before it routes.
  pi.on("before_agent_start", async (_event, context) => {
    ctx = context;
    busy = false;
    if (!path) return;
    await check();
    flush();
  });
  pi.on("agent_start", () => {
    busy = true;
  });
  pi.on("agent_settled", () => {
    busy = false;
    flush();
  });
  pi.on("session_shutdown", () => close());
  return { check, close, settled: () => queue };
}
