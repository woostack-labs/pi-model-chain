import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { parseConfig, parseFallbackList, parseHomeConfig, parseTarget } from "../src/config.ts";
import { FALLBACK_ENV, FALLBACK_FLAG } from "../src/fallback.ts";
import { readConfigFile, serializeConfig, writeConfigFile } from "../src/store.ts";
import { harness, type Harness } from "./fallback-fixture.ts";

test("fallback keys split the effort at the last colon", () => {
  assert.deepEqual(parseTarget("openrouter/vendor/muse-ember-1.1:free:high"), {
    provider: "openrouter",
    model: "vendor/muse-ember-1.1:free",
    effort: "high",
  });
  for (const bad of [
    "opus:high",
    "main/opus",
    "main/opus:huge",
    "/opus:high",
    "main/:high",
    "main/op us:high",
    "main/opus*:high",
  ])
    assert.throws(() => parseTarget(bad), /provider\/model:effort/, bad);
});

test("fallbacks validate in model-chain.json and may stand without chains", () => {
  const config = parseConfig({
    version: 1,
    fallbacks: {
      "main/opus:high": "alt/sol:high",
      "main/opus:medium": " alt/sol:medium ",
      "main/sonnet:medium": "",
    },
  });
  assert.deepEqual(Object.keys(config.chains), []);
  assert.deepEqual(
    { ...config.fallbacks },
    {
      "main/opus:high": "alt/sol:high",
      "main/opus:medium": "alt/sol:medium",
      "main/sonnet:medium": "",
    },
  );
  assert.throws(() => parseConfig({ version: 1 }), /named chains/);
  assert.throws(() => parseConfig({ version: 1, chains: {}, fallbacks: {} }), /chain or fallback/);
  assert.throws(() => parseConfig({ version: 1, fallbacks: { "main/opus:high": 3 } }), /string/);
  assert.throws(
    () => parseConfig({ version: 1, fallbacks: { "chain/work:off": "alt/sol:high" } }),
    /real models/,
  );
  assert.throws(
    () => parseConfig({ version: 1, fallbacks: { "main/opus:high": "chain/work:off" } }),
    /real model/,
  );
  assert.throws(
    () => parseConfig({ version: 1, fallbacks: { "main/opus:high": "main/opus:high" } }),
    /itself/,
  );
  assert.throws(() => parseConfig({ version: 1, fallbacks: [] }), /object/);
});

test("the per-home file holds fallbacks only", () => {
  assert.deepEqual(
    { ...parseHomeConfig({ fallbacks: { "main/opus:medium": "alt/sol:xhigh" } }).fallbacks },
    { "main/opus:medium": "alt/sol:xhigh" },
  );
  assert.ok(parseHomeConfig({ version: 1, fallbacks: {} }));
  assert.throws(() => parseHomeConfig({ fallbacks: {}, chains: {} }), /Unknown/);
  assert.throws(() => parseHomeConfig({ version: 2, fallbacks: {} }), /version 1/);
  assert.throws(() => parseHomeConfig({}), /fallbacks must be an object/);
});

test("the per-process list is from=to pairs; an empty to disables a mapping", () => {
  assert.deepEqual(
    { ...parseFallbackList(" main/opus:medium = alt/sol:xhigh , main/opus:high=,") },
    { "main/opus:medium": "alt/sol:xhigh", "main/opus:high": "" },
  );
  assert.throws(() => parseFallbackList("main/opus:high"), /from=to/);
  assert.throws(() => parseFallbackList("main/opus=alt/sol:high"), /provider\/model:effort/);
});

test("saving chains keeps fallbacks, and a fallback-only file round-trips", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "model-chain-fallbacks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "model-chain.json");
  const only = parseConfig({ version: 1, fallbacks: { "main/opus:high": "alt/sol:high" } });
  assert.equal(
    serializeConfig(only),
    '{\n  "version": 1,\n  "fallbacks": {\n    "main/opus:high": "alt/sol:high"\n  }\n}\n',
  );
  const raw = await writeConfigFile(path, only, undefined);
  const read = await readConfigFile(path);
  assert.equal(read.raw, raw);
  // The /chain manager saves `{ ...config, chains }`: fallbacks survive.
  const chains = {
    work: [{ provider: "main", model: "opus", effort: "high" as const }],
  };
  await writeConfigFile(path, { ...read.config, chains }, raw);
  const saved = await readConfigFile(path);
  assert.deepEqual({ ...saved.config.fallbacks }, { "main/opus:high": "alt/sol:high" });
  assert.deepEqual(Object.keys(saved.config.chains), ["work"]);
});

/**
 * Load the packaged entry point with a global file, a per-home file, the environment variable
 * and the flag, and read which fallback `/chain-status` reports for each selection.
 */
async function layered(
  t: test.TestContext,
  options: { home?: object; env?: string; flag?: string; trusted?: boolean },
) {
  const root = await mkdtemp(join(tmpdir(), "model-chain-layers-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "home");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const fallbacks = {
    "main/opus:high": "alt/sol:high",
    "main/opus:medium": "alt/sol:high",
    "main/opus:low": "alt/sol:high",
    "main/sonnet:high": "alt/sol:high",
  };
  await writeFile(join(agentDir, "model-chain.json"), JSON.stringify({ version: 1, fallbacks }));
  const homeFile = join(cwd, ".pi", "model-chain.json");
  if (options.home) await writeFile(homeFile, JSON.stringify(options.home));
  const previous = { dir: process.env.PI_CODING_AGENT_DIR, env: process.env[FALLBACK_ENV] };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (options.env === undefined) delete process.env[FALLBACK_ENV];
  else process.env[FALLBACK_ENV] = options.env;
  let h: Harness;
  try {
    h = await harness({
      extensions: [],
      agentDir,
      cwd,
      projectTrusted: options.trusted ?? true,
      additionalExtensionPaths: [resolve("index.ts")],
      flags: options.flag === undefined ? {} : { [FALLBACK_FLAG]: options.flag },
    });
  } finally {
    if (previous.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.dir;
    if (previous.env === undefined) delete process.env[FALLBACK_ENV];
    else process.env[FALLBACK_ENV] = previous.env;
  }
  t.after(async () => {
    await h.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    h,
    homeFile,
    /** The fallback `/chain-status` reports for `provider/model:effort`, or undefined. */
    async fallbackFor(spec: string) {
      const target = parseTarget(spec);
      await h.session.setModel(h.runtime.getModel(target.provider, target.model)!);
      h.session.setThinkingLevel(target.effort);
      await h.session.prompt("/chain-status");
      const entry = h.session.sessionManager
        .getBranch()
        .findLast((e) => e.type === "custom_message" && e.customType === "model-chain.status");
      assert.ok(entry?.type === "custom_message");
      const lines = (entry.details as { fallback: string[] | null }).fallback ?? [];
      return lines[0]?.match(/→ (\S+)$/)?.[1];
    },
  };
}

test("layers merge key by key: global < home < env < flag", async (t) => {
  const s = await layered(t, {
    home: {
      fallbacks: {
        "main/opus:medium": "alt/sol:medium",
        "main/opus:low": "alt/sol:medium",
        "main/sonnet:high": "alt/sol:medium",
      },
    },
    env: "main/opus:low=alt/sol:low,main/sonnet:high=alt/sol:low",
    flag: "main/sonnet:high=alt/sol:xhigh",
  });
  assert.equal(await s.fallbackFor("main/opus:high"), "alt/sol:high");
  assert.equal(await s.fallbackFor("main/opus:medium"), "alt/sol:medium");
  assert.equal(await s.fallbackFor("main/opus:low"), "alt/sol:low");
  assert.equal(await s.fallbackFor("main/sonnet:high"), "alt/sol:xhigh");
  assert.equal(await s.fallbackFor("main/sonnet:low"), undefined);
});

test("an empty value disables a mapping and off clears the lower layers", async (t) => {
  const s = await layered(t, { env: "main/opus:high=", flag: "off" });
  assert.equal(await s.fallbackFor("main/opus:high"), undefined);
  assert.equal(await s.fallbackFor("main/opus:medium"), undefined);
  const env = await layered(t, { env: "off", flag: "main/opus:high=alt/sol:low" });
  assert.equal(await env.fallbackFor("main/opus:high"), "alt/sol:low");
  assert.equal(await env.fallbackFor("main/opus:medium"), undefined);
});

test("an invalid environment value is ignored with a warning, not a load failure", async (t) => {
  const s = await layered(t, { env: "main/opus:high" });
  assert.equal(await s.fallbackFor("main/opus:high"), "alt/sol:high");
  await s.h.session.prompt("/chain-status");
  const entry = s.h.session.sessionManager
    .getBranch()
    .findLast((e) => e.type === "custom_message" && e.customType === "model-chain.status");
  assert.match(
    String(entry?.type === "custom_message" && entry.content),
    /Ignoring PI_MODEL_CHAIN_FALLBACKS: Expected from=to/,
  );
});

test("the per-home file is read only for a trusted project, and reloads live", async (t) => {
  const home = { fallbacks: { "main/opus:medium": "alt/sol:xhigh" } };
  const untrusted = await layered(t, { home, trusted: false });
  assert.equal(await untrusted.fallbackFor("main/opus:medium"), "alt/sol:high");

  const s = await layered(t, { home });
  assert.equal(await s.fallbackFor("main/opus:medium"), "alt/sol:xhigh");
  await writeFile(
    `${s.homeFile}.tmp`,
    JSON.stringify({ fallbacks: { "main/opus:medium": "alt/sol:low" } }),
  );
  await rename(`${s.homeFile}.tmp`, s.homeFile);
  let found: string | undefined;
  for (let i = 0; i < 60 && found !== "alt/sol:low"; i++) {
    await delay(100);
    found = await s.fallbackFor("main/opus:medium");
  }
  assert.equal(found, "alt/sol:low");
  // Removing the file falls back to the global mapping.
  await rm(s.homeFile);
  for (let i = 0; i < 60 && found !== "alt/sol:high"; i++) {
    await delay(100);
    found = await s.fallbackFor("main/opus:medium");
  }
  assert.equal(found, "alt/sol:high");
});
