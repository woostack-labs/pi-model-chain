import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  ATTEMPT_CHANNEL,
  type AttemptCandidate,
  type AttemptOutcome,
  type AttemptService,
  type OfferAttemptService,
} from "../index.ts";
import { installChain } from "../src/chain.ts";
import { parseConfig, parseTarget } from "../src/config.ts";
import { installFallback } from "../src/fallback.ts";
import { harness, type Step } from "./fallback-fixture.ts";

const primary = "main/opus:high";
const backup = "alt/sol:low";
const config = parseConfig({
  version: 1,
  chains: { pair: [primary, backup].map(parseTarget) },
  fallbacks: { [primary]: backup },
  probeIntervalMinutes: 1,
});

async function setup(
  t: test.TestContext,
  named: boolean,
  options: {
    listener?: boolean;
    native?: boolean;
    scoped?: string[];
    streamEvent?: () => unknown;
  } = {},
) {
  let now = 1_000_000;
  const candidates: AttemptCandidate[] = [];
  const outcomes: AttemptOutcome[] = [];
  const trace: string[] = [];
  const deny = new Set<number>();
  const service: AttemptService = {
    async begin(candidate) {
      const id = candidates.push(candidate);
      await setImmediate();
      trace.push(`${id}:${candidate.model}`);
      if (deny.has(id)) return "unavailable";
      return {
        async finish(outcome) {
          await setImmediate();
          trace.push(`${id}:${outcome.kind}`);
          outcomes.push(outcome);
        },
      };
    },
  };
  const h = await harness({
    scoped: options.scoped,
    streamEvent: options.streamEvent,
    settings: {
      retry: {
        enabled: options.native ?? true,
        maxRetries: 2,
        baseDelayMs: 1,
        provider: { maxRetries: 0 },
      },
    },
    extensions: [
      (pi) => {
        installFallback(pi, {
          env: "",
          now: () => now,
          probeIntervalMinutes: () => 1,
        }).setFallbacks("global", config.fallbacks);
        installChain(pi, config, { now: () => now });
      },
      (pi) => {
        if (options.listener !== false)
          pi.events.on(ATTEMPT_CHANNEL, (offer) => (offer as OfferAttemptService)(service));
      },
    ],
  });
  t.after(() => h.close());
  if (named) await h.session.setModel(h.runtime.getModel("chain", "pair")!);
  return {
    h,
    candidates,
    outcomes,
    trace,
    deny,
    service,
    advance() {
      now += 60_000;
    },
    async run(...steps: Step[]) {
      const before = h.calls.length;
      h.script.push(...steps);
      await h.session.prompt("test");
      assert.deepEqual(h.script, []);
      return h.calls.slice(before).map((call) => `${call.model}:${call.reasoning}`);
    },
  };
}

for (const named of [false, true]) {
  const path = named ? "chain" : "mapping";
  test(`${path}: no service preserves the existing retry and switch policy`, async (t) => {
    const s = await setup(t, named, { listener: false });
    const failures = named ? 3 : 1;
    assert.deepEqual(await s.run(...Array<Step>(failures).fill("usage"), "text"), [
      ...Array(failures).fill(primary),
      backup,
    ]);
    assert.deepEqual(s.trace, []);
  });

  for (const native of [false, true])
    test(`${path}: every attempt owns its completion through retries (Pi retry ${native}) and a tool loop`, async (t) => {
      const s = await setup(t, named, { native });
      assert.deepEqual(await s.run("e429", "e503", "e429", "tool", "text"), [
        primary,
        primary,
        primary,
        backup,
        backup,
      ]);
      assert.deepEqual(s.trace, [
        "1:opus",
        "1:other",
        "2:opus",
        "2:other",
        "3:opus",
        "3:other",
        "4:sol",
        "4:success",
        "5:sol",
        "5:success",
      ]);
      assert.deepEqual(s.candidates[0], {
        provider: "main",
        model: "opus",
        api: "openai-completions",
      });
      assert.deepEqual(s.candidates.at(-1), {
        provider: "alt",
        model: "sol",
        api: "openai-completions",
      });
    });

  test(`${path}: all denied stops without a provider call, then a denied retry switches once`, async (t) => {
    const s = await setup(t, named);
    s.deny.add(1).add(2).add(4);
    assert.deepEqual(await s.run(), []);
    assert.deepEqual(s.trace, ["1:opus", "2:sol"]);
    assert.deepEqual(await s.run("e429", "text"), [primary, backup]);
    assert.deepEqual(s.trace.slice(2), ["3:opus", "3:other", "4:opus", "5:sol", "5:success"]);
  });

  test(`${path}: a denied switch after real failures stops without retrying either target`, async (t) => {
    const s = await setup(t, named);
    const failures = named ? 3 : 1;
    s.deny.add(failures + 1);
    assert.deepEqual(
      await s.run(...Array<Step>(failures).fill("usage")),
      Array(failures).fill(primary),
    );
    assert.equal(s.candidates.at(-1)?.model, "sol");
    assert.equal(s.outcomes.length, failures);
    assert.equal(s.candidates.length, failures + 1);
  });

  test(`${path}: deny initial and due probe, pair a real failed probe and recovery`, async (t) => {
    const s = await setup(t, named);
    s.deny.add(1).add(3);
    assert.deepEqual(await s.run("text"), [backup]);
    s.advance();
    assert.deepEqual(await s.run("text"), [backup]);
    s.advance();
    assert.deepEqual(await s.run("partial-usage", "text"), [primary, backup]);
    s.advance();
    assert.deepEqual(await s.run("text"), [primary]);
    assert.deepEqual(s.trace, [
      "1:opus",
      "2:sol",
      "2:success",
      "3:opus",
      "4:sol",
      "4:success",
      "5:opus",
      "5:other",
      "6:sol",
      "6:success",
      "7:opus",
      "7:success",
    ]);
  });

  test(`${path}: exhaustion and sweep admit only real attempts`, async (t) => {
    const s = await setup(t, named);
    const failures = named ? 3 : 1;
    await s.run(...Array<Step>(2 * failures).fill("usage"));
    assert.equal(s.outcomes.length, 2 * failures);
    assert.deepEqual(await s.run("e503", "text"), [primary, backup]);
    assert.deepEqual(
      s.candidates.map((c) => c.model),
      s.h.calls.map((c) => c.model.split("/")[1]),
    );
    assert.equal(s.outcomes.length, s.h.calls.length);
  });

  test(`${path}: cancellation during admission releases the handle without dispatch`, async (t) => {
    const s = await setup(t, named);
    const begin = s.service.begin;
    s.service.begin = async (candidate) => {
      void s.h.session.abort();
      return begin(candidate);
    };
    assert.deepEqual(await s.run(), []);
    assert.deepEqual(s.trace, ["1:opus", "1:aborted"]);
  });

  test(`${path}: an aborted stream cannot confirm exhaustion or leak into the next attempt`, async (t) => {
    const s = await setup(t, named, { streamEvent: () => ({ type: "error", error: limit() }) });
    assert.deepEqual(await s.run("aborted"), [primary]);
    assert.deepEqual(await s.run("text"), [primary]);
    assert.deepEqual(s.outcomes, [{ kind: "aborted" }, { kind: "success" }]);
  });

  test(`${path}: Pi's structured stream event supplies a reset only for its failed attempt`, async (t) => {
    const evidence = limit();
    const events = [{ type: "response.failed", response: { error: evidence } }];
    const s = await setup(t, named, { streamEvent: () => events.shift() });
    assert.deepEqual(await s.run("partial-usage", "text"), [primary, named ? primary : backup]);
    assert.deepEqual(s.outcomes, [
      { kind: "subscription-exhausted", resetAt: evidence.resets_at * 1000 },
      { kind: "success" },
    ]);
  });
}

function limit() {
  return { code: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 3600 };
}

test("ambiguous 429, billing, credits, outages, bad resets and unrelated events are not evidence", async (t) => {
  const events = [
    undefined,
    { ...limit(), code: "rate_limit_exceeded" },
    { ...limit(), code: "billing" },
    { ...limit(), code: "insufficient_quota" },
    { ...limit(), resets_at: 1 },
    { ...limit(), resets_at: "1" },
    { ...limit(), resets_at: Date.now() },
    { code: "usage_limit_reached" },
  ];
  const s = await setup(t, true, { streamEvent: () => ({ type: "error", error: events.shift() }) });
  for (const step of [
    "friendly429",
    "e429",
    "billing",
    "credits",
    "e503",
    "usage",
    "usage",
    "usage",
  ] as const) {
    await s.run(step, "text");
    assert.deepEqual(s.outcomes.splice(0), [{ kind: "other" }, { kind: "success" }]);
  }
});

test("a bypass or rejected callback leaves the request alone", async (t) => {
  const s = await setup(t, false);
  let finished = 0;
  s.service.begin = async () => undefined;
  assert.deepEqual(await s.run("text"), [primary]);
  s.service.begin = async () => {
    throw new Error();
  };
  assert.deepEqual(await s.run("text"), [primary]);
  s.service.begin = async () => ({
    async finish() {
      finished++;
      throw new Error();
    },
  });
  assert.deepEqual(await s.run("text"), [primary]);
  assert.equal(finished, 1);
});

test("status, reset, direct routing and unmapped models never acquire an attempt", async (t) => {
  const s = await setup(t, true);
  await s.h.session.prompt("/chain-status");
  await s.h.session.prompt("/chain-reset");
  await s.h.runtime.resolveModel(s.h.session.model!, [], {
    reason: "direct",
    thinkingLevel: "off",
  });
  await s.h.session.setModel(s.h.runtime.getModel("main", "sonnet")!);
  await s.run("text");
  assert.deepEqual(s.trace, []);
});

test("denying a mapped primary never offers an out-of-scope backup", async (t) => {
  const s = await setup(t, false, { scoped: ["main/opus"] });
  s.deny.add(1);
  assert.deepEqual(await s.run(), []);
  assert.deepEqual(s.trace, ["1:opus"]);
});
