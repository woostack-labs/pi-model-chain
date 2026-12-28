import assert from "node:assert/strict";
import test from "node:test";
import { ATTEMPT_CHANNEL, type AttemptOutcome, type OfferAttemptService } from "../index.ts";
import { installChain } from "../src/chain.ts";
import { parseConfig, parseTarget } from "../src/config.ts";
import { installFallback } from "../src/fallback.ts";
import { harness } from "./fallback-fixture.ts";

const primary = "anthropic/claude-fixture:off";
const backup = "alt/sol:low";
const config = parseConfig({
  version: 1,
  chains: { pair: [primary, backup].map(parseTarget) },
  fallbacks: { [primary]: backup, [backup]: primary },
});

// Synthetic markers test header propagation, not what any account receives.
const markers = {
  "retry-after": "0",
  "anthropic-ratelimit-requests-remaining": "0",
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
};
function failure(
  status = 429,
  type = "rate_limit_error",
  message = "Too many requests",
  details?: unknown,
) {
  return Response.json(
    { type: "error", error: { type, message, details } },
    { status, headers: markers },
  );
}
function success() {
  const events = [
    {
      type: "message_start",
      message: {
        id: "fixture",
        role: "assistant",
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { ...markers, "content-type": "text/event-stream" } },
  );
}

async function setup(
  t: test.TestContext,
  named: boolean,
  { providerRetries = 0, abortOnSuccess = false, listen = true } = {},
) {
  const responses: number[] = [];
  const outcomes: [string, AttemptOutcome][] = [];
  const h = await harness({
    settings: {
      retry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 1,
        provider: { maxRetries: providerRetries },
      },
    },
    extensions: [
      (pi) => {
        installFallback(pi, { env: "" }).setFallbacks("global", config.fallbacks);
        installChain(pi, config);
      },
      (pi) => {
        pi.on("after_provider_response", ({ status, headers }, ctx) => {
          if (abortOnSuccess && status === 200) ctx.abort();
          responses.push(
            Object.entries(markers).every(([key, value]) => headers[key] === value) ? status : -1,
          );
        });
        if (listen)
          pi.events.on(ATTEMPT_CHANNEL, (offer) =>
            (offer as OfferAttemptService)({
              async begin({ model }) {
                return {
                  finish(outcome) {
                    outcomes.push([model, outcome]);
                  },
                };
              },
            }),
          );
      },
    ],
  });
  t.after(() => h.close());
  // Use Pi's actual Anthropic transport and SDK with a dummy OAuth marker, not a custom stream.
  h.runtime.registerProvider("anthropic", {
    api: "anthropic-messages",
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture-sk-ant-oat",
    models: [
      {
        id: "claude-fixture",
        name: "fixture",
        reasoning: false,
        input: ["text"],
        contextWindow: 100000,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  await h.session.setModel(
    named
      ? h.runtime.getModel("chain", "pair")!
      : h.runtime.getModel("anthropic", "claude-fixture")!,
  );
  return { h, responses, outcomes, run: () => h.session.prompt("test") };
}

function stub(t: test.TestContext, ...replies: (Response | Error)[]) {
  const oauth: boolean[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    oauth.push(new Headers(init.headers).get("authorization")?.startsWith("Bearer ") === true);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? failure(403, "permission_error");
  });
  return oauth;
}

for (const named of [false, true]) {
  const path = named ? "chain" : "mapping";
  test(`${path}: Pi exposes failed and successful response headers within one provider retry`, async (t) => {
    const oauth = stub(t, failure(), success());
    const s = await setup(t, named, { providerRetries: 1 });
    await s.run();
    assert.deepEqual(oauth, [true, true]);
    assert.deepEqual(s.responses, [429, 200]);
    assert.deepEqual(s.outcomes, [["claude-fixture", { kind: "success" }]]);
  });
  test(`${path}: an aborted 200 stream after a 429 is not a limit`, async (t) => {
    stub(t, failure(), success());
    const s = await setup(t, named, { providerRetries: 1, abortOnSuccess: true });
    await s.run();
    assert.deepEqual(s.responses, [429, 200]);
    assert.deepEqual(s.outcomes, [["claude-fixture", { kind: "aborted" }]]);
  });
  test(`${path}: Pi exposes the final 429 for each native attempt before switching`, async (t) => {
    const oauth = stub(t, failure(), failure(), failure());
    const s = await setup(t, named);
    await s.run();
    assert.deepEqual(oauth, [true, true, true]);
    assert.deepEqual(s.responses, [429, 429, 429]);
    assert.deepEqual(s.outcomes, [
      ["claude-fixture", { kind: "rate-limited" }],
      ["claude-fixture", { kind: "rate-limited" }],
      ["claude-fixture", { kind: "rate-limited" }],
      ["sol", { kind: "success" }],
    ]);
  });

  test(`${path}: a native retry is separate from the failed attempt`, async (t) => {
    stub(t, failure(429, "rate_limit_error", "Rate limit exceeded"), success());
    const s = await setup(t, named);
    await s.run();
    assert.deepEqual(s.outcomes, [
      ["claude-fixture", { kind: "rate-limited" }],
      ["claude-fixture", { kind: "success" }],
    ]);
  });

  test(`${path}: no listener leaves native retry behavior intact`, async (t) => {
    stub(t, failure(), success());
    const s = await setup(t, named, { listen: false });
    await s.run();
    assert.deepEqual(s.responses, [429, 200]);
    assert.deepEqual(s.outcomes, []);
    assert.equal(s.h.session.getLastAssistantText(), "ok");
  });
}

test("a mapped backup keeps the failed attempt even when fallback annotates the last error", async (t) => {
  stub(t, failure(), failure(), failure());
  const s = await setup(t, false);
  await s.h.session.setModel(s.h.runtime.getModel("alt", "sol")!);
  s.h.session.setThinkingLevel("low");
  s.h.script.push("usage");
  await s.run();
  assert.deepEqual(s.outcomes, [
    ["sol", { kind: "other" }],
    ["claude-fixture", { kind: "rate-limited" }],
    ["claude-fixture", { kind: "rate-limited" }],
    ["claude-fixture", { kind: "rate-limited" }],
  ]);
});

test("only the final provider failure contributes to each native attempt", async (t) => {
  const outage = () => failure(503, "overloaded_error", "Service unavailable");
  stub(t, failure(), outage(), outage(), failure(), success());
  const s = await setup(t, true, { providerRetries: 1 });
  await s.run();
  assert.deepEqual(s.responses, [429, 503, 503, 429, 200]);
  assert.deepEqual(s.outcomes, [
    ["claude-fixture", { kind: "other" }],
    ["claude-fixture", { kind: "rate-limited" }],
    ["claude-fixture", { kind: "success" }],
  ]);
});

test("an earlier HTTP 429 cannot mask a transport failure without response headers", async (t) => {
  stub(t, failure(), new TypeError("network error"), success());
  const s = await setup(t, true, { providerRetries: 1 });
  await s.run();
  assert.equal(s.responses[0], 429);
  assert.deepEqual(s.outcomes[0], ["claude-fixture", { kind: "other" }]);
});

test("429s from billing, auth, incidental text, and outages are not throttling evidence", async (t) => {
  const failures = [
    failure(429, "billing_error"),
    failure(429, "rate_limit_error", "Rate limit exceeded", {
      error_code: "enforced_spend_limit_reached",
    }),
    failure(429, "rate_limit_error", "Rate limit for usage credits"),
    failure(429, "authentication_error"),
    failure(403, "permission_error", "429 rate limit"),
    failure(503, "overloaded_error", "429 rate limit"),
    failure(429, "rate_limit_error", "Service unavailable"),
    failure(429, "rate_limit_error", "Rate limit on the billing account"),
    failure(429, "rate_limit_error", "429: authentication unavailable"),
    failure(429, "rate_limit_error", "Incident number 429"),
    new Response("429 Too many requests", { status: 429, headers: markers }),
    new Response(null, { status: 429, headers: markers }),
  ];
  stub(t, ...failures.flatMap((response) => [response, success()]));
  const s = await setup(t, true);
  for (const response of failures) {
    await s.run();
    if (s.outcomes.length === 1) await s.run();
    assert.deepEqual(s.responses.splice(0), [response.status, 200]);
    assert.deepEqual(s.outcomes.splice(0), [
      ["claude-fixture", { kind: "other" }],
      ["claude-fixture", { kind: "success" }],
    ]);
  }
});

test("simultaneous Pi sessions on the same model keep independent response evidence", async (t) => {
  const a = await setup(t, true);
  const b = await setup(t, false);
  let first!: () => void;
  const waiting = new Promise<void>((resolve) => {
    first = resolve;
  });
  let resume!: () => void;
  const barrier = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) {
      first();
      await barrier;
      return failure();
    }
    return success();
  });
  const pending = a.run();
  await waiting;
  await b.run();
  resume();
  await pending;
  assert.deepEqual(a.outcomes, [
    ["claude-fixture", { kind: "rate-limited" }],
    ["claude-fixture", { kind: "success" }],
  ]);
  assert.deepEqual(b.outcomes, [["claude-fixture", { kind: "success" }]]);
});
