import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { installChain } from "../src/chain.ts";
import { parseConfig } from "../src/config.ts";
import { fixture } from "./sdk-fixture.ts";

const MINUTE = 60_000;
const config = (models = ["a", "b"], probeIntervalMinutes?: number) =>
  parseConfig({
    version: 1,
    ...(probeIntervalMinutes === undefined ? {} : { probeIntervalMinutes }),
    chains: { probe: models.map((model) => ({ provider: "fixture", model, effort: "off" })) },
  });

/** A fixture whose chain reads a test-controlled clock. */
async function probing(
  error: string | ((attempt: number) => string),
  models?: string[],
  script?: (attempt: number) => "tool" | "partial" | "success" | "error" | "length",
  probeIntervalMinutes?: number,
) {
  const clock = { now: 1_000_000, perTool: 0 };
  const f = await fixture(
    error,
    (pi) => {
      installChain(pi, config(models, probeIntervalMinutes), { now: () => clock.now });
      pi.registerTool({
        name: "counter",
        label: "Counter",
        description: "Count",
        parameters: Type.Object({}),
        async execute() {
          clock.now += clock.perTool;
          return { content: [{ type: "text", text: "counted" }], details: {} };
        },
      });
    },
    script,
  );
  await f.session.setModel(f.runtime.getModel("chain", "probe")!);
  const state = () => {
    const entry = f.session.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === "model-chain.state.v1");
    assert.ok(entry?.type === "custom");
    return entry.data as { index: number; failures: number; exhausted: boolean; since?: number };
  };
  const status = async () => {
    await f.session.prompt("/chain-status");
    const entry = f.session.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom_message" && e.customType === "model-chain.status");
    assert.ok(entry?.type === "custom_message");
    return String(entry.content);
  };
  return { ...f, clock, state, status };
}

for (const error of ["insufficient_quota", "429 rate limit exceeded"]) {
  test(`a fallback probes step 1 once per interval and a failed probe returns at once: ${error}`, async () => {
    const f = await probing(error);
    try {
      await f.session.prompt("fall back");
      assert.deepEqual(f.calls, ["a", "a", "a", "b"]);
      assert.equal(f.state().since, f.clock.now);

      f.clock.now += 59 * MINUTE;
      await f.session.prompt("still inside the interval");
      assert.deepEqual(f.calls.slice(4), ["b"]);

      f.clock.now += MINUTE;
      await f.session.prompt("probe now");
      // Exactly one failed step 1 call, then the fallback answers in the same turn.
      assert.deepEqual(f.calls.slice(5), ["a", "b"]);
      assert.equal(f.state().index, 1);
      assert.equal(f.state().failures, 0, "the probe spends none of the fallback's retries");
      assert.equal(f.state().since, f.clock.now, "the probe restarts the interval");
      const projection = f.projections.at(-1) as Array<{ role: string; stopReason?: string }>;
      assert.equal(projection.filter((m) => m.stopReason === "error").length, 0);
      assert.equal(f.session.state.messages.at(-1)?.role, "assistant");

      await f.session.prompt("back on the fallback");
      assert.deepEqual(f.calls.slice(7), ["b"]);
    } finally {
      await f.close();
    }
  });
}

for (const error of ["insufficient_quota", "429 rate limit exceeded"]) {
  test(`a zero probe interval probes once per turn and a failed probe still falls back: ${error}`, async () => {
    const f = await probing(error, undefined, undefined, 0);
    try {
      await f.session.prompt("fall back");
      assert.deepEqual(f.calls, ["a", "a", "a", "b"]);
      await f.session.prompt("probe, then fall back");
      assert.deepEqual(f.calls.slice(4), ["a", "b"]);
      assert.equal(f.state().index, 1);
      assert.equal(f.state().failures, 0);
      await f.session.prompt("probe again next turn");
      assert.deepEqual(f.calls.slice(6), ["a", "b"]);
      assert.equal(f.state().index, 1);
    } finally {
      await f.close();
    }
  });
}

test("a zero probe interval probes once per user turn, not on each tool round", async () => {
  const errors = new Set([1, 2, 3, 5, 9]);
  const f = await probing(
    "insufficient_quota",
    undefined,
    (attempt) =>
      errors.has(attempt) ? "error" : attempt === 6 || attempt === 7 ? "tool" : "success",
    0,
  );
  try {
    await f.session.prompt("fall back");
    assert.deepEqual(f.calls, ["a", "a", "a", "b"]);
    await f.session.prompt("probe once, then two tool rounds on the fallback");
    assert.deepEqual(f.calls.slice(4), ["a", "b", "b", "b"]);
    assert.equal(f.state().index, 1);
    await f.session.prompt("the next user turn probes once again");
    assert.deepEqual(f.calls.slice(8), ["a", "b"]);
  } finally {
    await f.close();
  }
});

test("a positive interval probes at most once per user turn, even if it elapses mid-turn", async () => {
  const errors = new Set([1, 2, 3, 5]);
  const f = await probing(
    "insufficient_quota",
    undefined,
    (attempt) =>
      errors.has(attempt) ? "error" : attempt === 6 || attempt === 7 ? "tool" : "success",
    1,
  );
  try {
    await f.session.prompt("fall back");
    f.clock.now += 2 * MINUTE;
    f.clock.perTool = 2 * MINUTE;
    await f.session.prompt("the interval passes again during each tool round");
    assert.deepEqual(f.calls.slice(4), ["a", "b", "b", "b"]);
  } finally {
    await f.close();
  }
});

test("a failed probe sends no backoff delay before the fallback", async () => {
  const f = await probing("insufficient_quota");
  try {
    await f.session.prompt("fall back");
    f.settings.applyOverrides({ retry: { baseDelayMs: 5_000, maxAgentDelayMs: 5_000 } });
    f.clock.now += 60 * MINUTE;
    const started = Date.now();
    await f.session.prompt("probe without waiting");
    assert.deepEqual(f.calls.slice(4), ["a", "b"]);
    assert.ok(Date.now() - started < 4_000, "no retry backoff ran");
  } finally {
    await f.close();
  }
});

test("a successful probe stays on step 1", async () => {
  const f = await probing("insufficient_quota", undefined, (attempt) =>
    attempt <= 3 ? "error" : "success",
  );
  try {
    await f.session.prompt("fall back");
    assert.deepEqual(f.calls, ["a", "a", "a", "b"]);
    f.clock.now += 60 * MINUTE;
    await f.session.prompt("probe succeeds");
    assert.deepEqual(f.calls.slice(4), ["a"]);
    assert.equal(f.state().index, 0);
    assert.equal(f.state().since, undefined);
    f.clock.now += 600 * MINUTE;
    await f.session.prompt("stays on step 1");
    assert.deepEqual(f.calls.slice(5), ["a"]);
    const status = await f.status();
    assert.match(status, /Current step: 1 of 2 \(fixture\/a:off\)\./);
    assert.doesNotMatch(status, /Next probe/);
  } finally {
    await f.close();
  }
});

for (const error of ["insufficient_quota", "503 service unavailable"]) {
  test(`an all-down exhausted chain makes one call per step each turn and stays exhausted: ${error}`, async () => {
    const f = await probing(error, undefined, () => "error");
    try {
      await f.session.prompt("exhaust");
      assert.deepEqual(f.calls, ["a", "a", "a", "b", "b", "b"]);
      assert.equal(f.state().exhausted, true);
      assert.match(
        await f.status(),
        /Exhausted: every step failed\. The next turn tries each step once, in order, from step 1\./,
      );
      await f.session.prompt("still down");
      assert.deepEqual(f.calls.slice(6), ["a", "b"]);
      assert.equal(f.state().exhausted, true);
      await f.session.prompt("still down again");
      assert.deepEqual(f.calls.slice(8), ["a", "b"]);
      assert.equal(f.state().exhausted, true);
    } finally {
      await f.close();
    }
  });
}

test("after exhaustion, the first later step that answers becomes current with its full budget", async () => {
  const f = await probing("insufficient_quota", undefined, (attempt) =>
    attempt <= 7 || attempt === 9 || attempt === 10 ? "error" : "success",
  );
  try {
    await f.session.prompt("exhaust");
    assert.deepEqual(f.calls, ["a", "a", "a", "b", "b", "b"]);
    await f.session.prompt("step 2 answers");
    assert.deepEqual(f.calls.slice(6), ["a", "b"]);
    assert.equal(f.state().exhausted, false);
    assert.equal(f.state().index, 1);
    const projection = f.projections.at(-1) as Array<{ role: string; stopReason?: string }>;
    assert.equal(projection.filter((m) => m.stopReason === "error").length, 0);
    await f.session.prompt("normal retries again");
    assert.deepEqual(f.calls.slice(8), ["b", "b", "b"]);
    assert.equal(f.state().index, 1);
  } finally {
    await f.close();
  }
});

test("an exhausted chain tries step 1 again on the next turn and stays there when it works", async () => {
  const f = await probing("insufficient_quota", undefined, (attempt) =>
    attempt <= 6 ? "error" : "success",
  );
  try {
    await f.session.prompt("exhaust");
    assert.deepEqual(f.calls, ["a", "a", "a", "b", "b", "b"]);
    assert.equal(f.state().exhausted, true);
    await f.session.prompt("recover");
    assert.deepEqual(f.calls.slice(6), ["a"]);
    assert.equal(f.state().exhausted, false);
    assert.equal(f.state().index, 0);
    await f.session.prompt("still step 1");
    assert.deepEqual(f.calls.slice(7), ["a"]);
  } finally {
    await f.close();
  }
});

test("/chain-status shows the current step and when the next probe runs", async () => {
  const f = await probing("insufficient_quota", ["a", "b"], undefined, 15);
  try {
    await f.session.prompt("fall back");
    f.clock.now += 4 * MINUTE + 1;
    let status = await f.status();
    assert.match(status, /Current step: 2 of 2 \(fixture\/b:off\)\./);
    assert.match(status, /Next probe of step 1: the first turn after 11 min\./);
    assert.match(status, /tries step 1 once every 15 min/);
    f.clock.now += 11 * MINUTE;
    status = await f.status();
    assert.match(status, /Next probe of step 1: the next turn\./);
  } finally {
    await f.close();
  }
});

test("an unavailable step 1 is not called; the interval restarts", async () => {
  const f = await probing("insufficient_quota", ["missing", "b"]);
  try {
    await f.session.prompt("missing step 1 is skipped");
    assert.deepEqual(f.calls, ["b"]);
    assert.equal(f.state().index, 1);
    f.clock.now += 60 * MINUTE;
    await f.session.prompt("probe finds no model");
    assert.deepEqual(f.calls, ["b", "b"]);
    assert.equal(f.state().since, f.clock.now);
  } finally {
    await f.close();
  }
});
