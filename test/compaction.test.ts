import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installChain } from "../src/chain.ts";
import { stepCompaction } from "../src/compaction.ts";
import { parseConfig } from "../src/config.ts";
import { fixture } from "./sdk-fixture.ts";

const config = () =>
  parseConfig({
    version: 1,
    chains: {
      probe: ["a", "b"].map((model) => ({ provider: "fixture", model, effort: "off" })),
    },
  });
// A 1M-window step 1 and a 500K-window step 2 that should both compact at about 300k tokens.
const windows = { a: 1_000_000, b: 500_000 };
const modelOverrides = {
  "chain/probe": { reserveTokens: 700_000, keepRecentTokens: 1 },
  "fixture/a": { reserveTokens: 700_000 },
  "fixture/b": { reserveTokens: 200_000 },
};

/** A chain session that falls back from `a` to `b` on its first turn, with compaction enabled. */
async function compacting(
  inputTokens: (attempt: number) => number,
  script: (attempt: number) => "tool" | "success" | "error" = (attempt) =>
    attempt <= 3 ? "error" : "success",
) {
  const ran: string[] = [];
  const cancelled: Array<{ reason: string; calls: number }> = [];
  let calls: string[] = [];
  let executions = 0;
  const f = await fixture(
    "insufficient_quota",
    (pi) => {
      installChain(pi, config());
      // Registered after the chain, so it only sees compactions the chain lets through.
      pi.on("session_before_compact", (event) => ({
        compaction: {
          summary: "Deterministic summary",
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
        },
      }));
      pi.on("session_compact", (event) => {
        ran.push(event.reason);
      });
      pi.on("session_compact_failed", (event) => {
        assert.equal(event.aborted, true, "a cancelled compaction reports no error");
        cancelled.push({ reason: event.reason, calls: calls.length });
      });
      pi.registerTool({
        name: "counter",
        label: "Counter",
        description: "Count",
        parameters: Type.Object({}),
        async execute() {
          executions++;
          return { content: [{ type: "text", text: "counted" }], details: {} };
        },
      });
    },
    script,
    { windows, inputTokens },
  );
  calls = f.calls;
  f.settings.applyOverrides({ compaction: { enabled: true, modelOverrides } });
  await f.session.setModel(f.runtime.getModel("chain", "probe")!);
  const errors = () =>
    f.session.state.messages.filter((m) => m.role === "assistant" && m.stopReason === "error")
      .length;
  /** Prompt, then wait for compaction that runs after the run settles. */
  const prompt = async (text: string) => {
    await f.session.prompt(text);
    await f.session.waitForIdle();
  };
  return { ...f, prompt, ran, cancelled, errors, executions: () => executions };
}

test("per-step compaction settings: step entry, then chain entry, then Pi settings, per key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "chain-compaction-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      compaction: {
        reserveTokens: 50_000,
        modelOverrides: {
          "chain/work": { reserveTokens: 700_000, keepRecentTokens: 40_000 },
          "openai-codex/gpt-sol": { reserveTokens: 200_000, keepRecentTokens: 30_000 },
          "anthropic/claude-opus": { reserveTokens: 700_000 },
        },
      },
    }),
  );
  await writeFile(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({
      compaction: { modelOverrides: { "anthropic/claude-opus": { reserveTokens: 800_000 } } },
    }),
  );
  const settings = SettingsManager.create(cwd, agentDir).getSettings();
  const step = (provider: string, model: string) => ({ provider, model });

  // The step's own entry wins; a missing key falls through to the chain entry.
  assert.deepEqual(stepCompaction(settings, step("openai-codex", "gpt-sol"), "work"), {
    enabled: true,
    reserveTokens: 200_000,
    keepRecentTokens: 30_000,
  });
  // Project settings win over global ones per key, as for any Pi setting.
  assert.deepEqual(stepCompaction(settings, step("anthropic", "claude-opus"), "work"), {
    enabled: true,
    reserveTokens: 800_000,
    keepRecentTokens: 40_000,
  });
  // A step without an entry uses the chain entry.
  assert.deepEqual(stepCompaction(settings, step("openai", "gpt-other"), "work"), {
    enabled: true,
    reserveTokens: 700_000,
    keepRecentTokens: 40_000,
  });
  // Without either entry: Pi's ordinary compaction settings, then its defaults.
  assert.deepEqual(stepCompaction(settings, step("openai", "gpt-other"), "other"), {
    enabled: true,
    reserveTokens: 50_000,
    keepRecentTokens: 20_000,
  });
  assert.deepEqual(stepCompaction({}, step("openai", "gpt-other"), "other"), {
    enabled: true,
    reserveTokens: 16_384,
    keepRecentTokens: 20_000,
  });
});

test("a mid-session fallback does not compact on every turn", async () => {
  const f = await compacting(() => 100_000);
  try {
    await f.prompt("fall back");
    for (const turn of ["two", "three", "four"]) await f.prompt(`turn ${turn}`);
    assert.deepEqual(f.calls, ["a", "a", "a", "b", "b", "b", "b"]);
    assert.deepEqual(f.ran, []);
    assert.ok(f.cancelled.length >= 3, "the chain-wide threshold fired and was cancelled");
    assert.ok(f.cancelled.every((item) => item.reason === "threshold"));
    assert.equal(f.errors(), 0);
  } finally {
    await f.close();
  }
});

test("cancelled compactions before a request, between tool turns and after the run keep the turn running", async () => {
  const f = await compacting(
    () => 100_000,
    (attempt) => (attempt <= 3 ? "error" : attempt === 5 ? "tool" : "success"),
  );
  try {
    await f.prompt("fall back");
    const before = f.cancelled.length;
    await f.prompt("run a tool, then answer");
    assert.deepEqual(f.calls.slice(4), ["b", "b"], "one request per turn, no retry loop");
    assert.equal(f.executions(), 1);
    assert.deepEqual(f.ran, []);
    // Pi's check before the prompt and the routed check before the first request (4 calls so
    // far), the routed check before the tool-loop request (5) and the check after the run (6).
    assert.deepEqual(
      f.cancelled.slice(before).map((item) => item.calls),
      [4, 4, 5, 6],
    );
    const last = f.session.state.messages.at(-1);
    assert.ok(last?.role === "assistant" && last.stopReason === "stop");
    assert.equal(f.errors(), 0);
  } finally {
    await f.close();
  }
});

test("a step whose window is smaller than the chain reserve still compacts at its own threshold", async () => {
  // Step 2 (500K window, reserve 200000) compacts above 300k tokens, not on every turn.
  const usage = [0, 0, 0, 100_000, 250_000, 350_000, 50_000];
  const f = await compacting((attempt) => usage[attempt - 1] ?? 50_000);
  try {
    await f.prompt("fall back");
    await f.prompt("250k tokens");
    assert.deepEqual(f.ran, []);
    await f.prompt("350k tokens");
    assert.deepEqual(f.ran, ["threshold"]);
    await f.prompt("after compaction");
    assert.deepEqual(f.ran, ["threshold"]);
    assert.deepEqual(f.calls, ["a", "a", "a", "b", "b", "b", "b"]);
    assert.equal(f.errors(), 0);
  } finally {
    await f.close();
  }
});

test("overflow compaction still runs when a step reaches its real window", async () => {
  const usage = [0, 0, 0, 100_000, 600_000];
  const f = await compacting((attempt) => usage[attempt - 1] ?? 50_000);
  try {
    await f.prompt("fall back");
    await f.prompt("over the 500K window");
    assert.ok(f.ran.includes("overflow"));
    assert.ok(!f.cancelled.some((item) => item.reason === "overflow"));
  } finally {
    await f.close();
  }
});
