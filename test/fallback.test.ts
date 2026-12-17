import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installChain } from "../src/chain.ts";
import { parseConfig } from "../src/config.ts";
import { FALLBACK_ENTRY, installFallback } from "../src/fallback.ts";
import { formatFallbackFooter } from "../src/fallback-status.ts";
import { harness, type Harness } from "./fallback-fixture.ts";

const OPUS = "main/opus:high";
const SOL = "alt/sol:high";
const MINUTE = 60_000;

/** A session on main/opus:high that falls back to alt/sol:high. */
async function start(
  t: test.TestContext,
  options: Partial<Parameters<typeof harness>[0]> & {
    fallbacks?: Record<string, string>;
    env?: string;
    probe?: number;
    extra?: (pi: ExtensionAPI) => void;
  } = {},
) {
  let now = 1_000_000;
  const warnings: string[] = [];
  let engine!: ReturnType<typeof installFallback>;
  const h = await harness({
    ...options,
    extensions: [
      (pi) => {
        engine = installFallback(pi, {
          env: options.env ?? "",
          now: () => now,
          probeIntervalMinutes: () => options.probe,
          warn: (message) => warnings.push(message),
        });
        engine.setFallbacks("global", options.fallbacks ?? { [OPUS]: SOL });
        options.extra?.(pi);
      },
      ...(options.extensions ?? []),
    ],
  });
  t.after(() => h.close());
  return {
    h,
    warnings,
    engine: () => engine,
    advance(minutes: number) {
      now += minutes * MINUTE;
    },
    /** Run one user turn with a script and return the requests it sent. */
    async turn(text: string, ...steps: Harness["script"]) {
      h.script.splice(0, h.script.length, ...steps);
      const before = h.calls.length;
      await h.session.prompt(text);
      assert.deepEqual(h.script, [], "every scripted response was used");
      return h.calls.slice(before).filter((call) => !call.warm);
    },
  };
}
const models = (calls: { model: string }[]) => calls.map((call) => call.model);
const branchTypes = (h: Harness, types: string[]) =>
  h.session.sessionManager
    .getBranch()
    .filter((entry) => types.includes(entry.type))
    .map((entry) => entry.type);
const lastError = (h: Harness) =>
  h.session.state.messages.findLast((message) => message.role === "assistant") as
    | { stopReason: string; errorMessage?: string }
    | undefined;

for (const maxRetries of [0, 1, 3])
  test(`three 429s mid tool loop switch to the fallback once (retry.maxRetries ${maxRetries})`, async (t) => {
    const s = await start(t, {
      settings: {
        retry: { enabled: true, maxRetries, baseDelayMs: 1, provider: { maxRetries: 0 } },
      },
    });
    const calls = await s.turn("do one action", "tool", "e429", "e429", "e429", "text");
    assert.deepEqual(models(calls), [
      "main/opus",
      "main/opus",
      "main/opus",
      "main/opus",
      "alt/sol",
    ]);
    const sol = calls.at(-1)!;
    // One user message, the completed tool call and result kept, the failed drafts omitted.
    assert.equal(sol.context, "U(do one action) A[main/opus:toolUse] R(call-1)");
    assert.equal(sol.reasoning, "high");
    assert.equal(s.h.toolRuns(), 1);
    assert.equal(s.h.users(), 1);
    assert.equal(s.h.where(), SOL);
    assert.equal(s.h.session.getLastAssistantText(), "answer from sol");
    assert.equal(s.engine().state()?.fallback, SOL);
    assert.equal(s.engine().hooked(), false, "no boundary hook after settle");
  });

test("a usage limit with a half-streamed tool call switches at once and never runs the call", async (t) => {
  const s = await start(t);
  const calls = await s.turn("do two actions", "tool", "partial-usage", "tool", "text");
  assert.deepEqual(models(calls), ["main/opus", "main/opus", "alt/sol", "alt/sol"]);
  assert.equal(calls[2].context, "U(do two actions) A[main/opus:toolUse] R(call-1)");
  assert.equal(
    s.h.toolRuns(),
    2,
    "the first call and the fallback's own call ran; the partial one never did",
  );
  assert.ok(calls.every((call) => call.users === 1));
  assert.equal(s.h.users(), 1);
  // The fallback stays selected for later turns until the probe interval passes.
  assert.deepEqual(models(await s.turn("next", "text")), ["alt/sol"]);
  assert.equal(s.h.users(), 2);
});

for (const step of ["ultra", "zai"] as const)
  test(`a provider limit Pi does not retry switches at once: ${step}`, async (t) => {
    const s = await start(t);
    const calls = await s.turn("hit a plan limit", step, "text");
    assert.deepEqual(models(calls), ["main/opus", "alt/sol"]);
    assert.equal(calls[1].users, 1);
    assert.equal(s.h.where(), SOL);
    assert.equal(s.h.session.getLastAssistantText(), "answer from sol");
  });

test("a failed probe returns to the fallback in the same turn; a successful probe stays on the primary", async (t) => {
  const s = await start(t, { probe: 30 });
  await s.turn("hit the limit", "usage", "text");
  assert.equal(s.h.where(), SOL);
  s.advance(29);
  assert.deepEqual(models(await s.turn("too early", "text")), ["alt/sol"]);
  s.advance(2);
  // The probe gets one attempt and its failure costs the fallback nothing.
  const failed = await s.turn("probe fails", "usage", "text");
  assert.deepEqual(models(failed), ["main/opus", "alt/sol"]);
  assert.equal(failed[1].context.match(/U\(probe fails\)/g)?.length, 1);
  assert.equal(failed[1].users, 3, "three user turns so far, none sent twice");
  assert.equal(s.h.where(), SOL);
  assert.equal(s.engine().state()?.failures, 0);
  // The next probe waits for a full interval again.
  assert.deepEqual(models(await s.turn("still on sol", "text")), ["alt/sol"]);
  s.advance(31);
  const back = await s.turn("probe succeeds", "text");
  assert.deepEqual(models(back), ["main/opus"]);
  assert.equal(s.h.where(), OPUS, "not left on the fallback after a successful probe");
  assert.equal(s.engine().state()?.fallback, undefined);
  assert.deepEqual(models(await s.turn("stays", "text")), ["main/opus"]);
  assert.equal(s.engine().hooked(), false);
});

test("the fallback has its own budget, then exhaustion, then one attempt per model", async (t) => {
  const s = await start(t);
  const calls = await s.turn("outage", "e503", "e503", "e503", "e503", "e503", "e503");
  // Pi's own retry would send more: the exhausted error must stop it.
  assert.deepEqual(models(calls), [
    "main/opus",
    "main/opus",
    "main/opus",
    "alt/sol",
    "alt/sol",
    "alt/sol",
  ]);
  assert.equal(lastError(s.h)?.stopReason, "error");
  assert.match(lastError(s.h)?.errorMessage ?? "", /out of budget.*503 service unavailable/);
  assert.equal(s.engine().state()?.exhausted, true);
  assert.equal(s.h.users(), 1);
  // The next user turn tries the primary once, then the fallback once.
  assert.deepEqual(models(await s.turn("still down", "e503", "e503")), ["main/opus", "alt/sol"]);
  assert.equal(s.engine().state()?.exhausted, true);
  const recovered = await s.turn("fallback is back", "e503", "text");
  assert.deepEqual(models(recovered), ["main/opus", "alt/sol"]);
  assert.equal(s.h.where(), SOL);
  assert.equal(s.engine().state()?.exhausted, false);
  assert.equal(s.engine().state()?.sweep, false);
  assert.equal(s.engine().hooked(), false);
});

test("terminal errors and unmapped models are left to Pi", async (t) => {
  const s = await start(t);
  assert.deepEqual(models(await s.turn("denied", "auth")), ["main/opus"]);
  assert.equal(s.h.where(), OPUS);
  assert.equal(s.engine().hooked(), false);
  await s.h.session.setModel(s.h.runtime.getModel("main", "sonnet")!);
  assert.deepEqual(models(await s.turn("no mapping", "usage")), ["main/sonnet"]);
  assert.equal(s.h.where(), "main/sonnet:high");
  assert.deepEqual(branchTypes(s.h, ["custom"]), []);
});

test("a model pick resets the fallback, and a resume keeps it until a model is set", async (t) => {
  const s = await start(t);
  await s.turn("hit the limit", "usage", "text");
  assert.equal(s.h.where(), SOL);
  // Picking the primary again (as a host's set_model does) makes it the primary at once.
  await s.h.session.setModel(s.h.runtime.getModel("main", "opus")!);
  s.h.session.setThinkingLevel("high");
  assert.equal(s.engine().state(), undefined);
  assert.deepEqual(models(await s.turn("back on opus", "text")), ["main/opus"]);

  await s.turn("limit again", "usage", "text");
  assert.equal(s.h.where(), SOL);
  // A resume without a model restores the fallback and its state.
  await s.h.reopen();
  assert.equal(s.h.where(), SOL);
  assert.equal(s.engine().state()?.primary, OPUS);
  assert.deepEqual(models(await s.turn("resumed", "text")), ["alt/sol"]);
  s.advance(61);
  assert.deepEqual(models(await s.turn("probe after resume", "text")), ["main/opus"]);
  await s.turn("limit once more", "usage", "text");
  // A resume with an explicit model starts on that model with no fallback in force.
  await s.h.reopen("main/opus");
  assert.equal(s.h.where(), OPUS);
  assert.equal(s.engine().state(), undefined);
  assert.deepEqual(models(await s.turn("restarted", "text")), ["main/opus"]);
});

test("an effort change while on the fallback starts over on the selected model", async (t) => {
  const s = await start(t, { fallbacks: { [OPUS]: SOL, "alt/sol:medium": "main/sonnet:low" } });
  await s.turn("hit the limit", "usage", "text");
  s.h.session.setThinkingLevel("medium");
  // alt/sol:medium is now the primary with its own mapping.
  const calls = await s.turn("sol medium fails", "usage", "text");
  assert.deepEqual(models(calls), ["alt/sol", "main/sonnet"]);
  assert.equal(calls[1].reasoning, "low");
  assert.equal(s.h.where(), "main/sonnet:low");
});

test("a fallback outside the session model scope is refused with one warning", async (t) => {
  const s = await start(t, { scoped: ["main/opus"] });
  assert.deepEqual(models(await s.turn("limit", "usage")), ["main/opus"]);
  assert.equal(s.h.where(), OPUS);
  assert.equal(s.engine().state()?.exhausted, true);
  assert.match(
    lastError(s.h)?.errorMessage ?? "",
    /out of budget.*outside the session model scope/,
  );
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /Not falling back from main\/opus:high to alt\/sol:high: outside/);
  // The next turn tries the primary once and refuses again, without another warning.
  assert.deepEqual(models(await s.turn("limit again", "usage")), ["main/opus"]);
  assert.equal(s.warnings.length, 1);
  assert.deepEqual(models(await s.turn("primary back", "text")), ["main/opus"]);
  assert.equal(s.engine().state()?.exhausted, false);
});

test("chain/* sessions route exactly as before and never trigger the fallback", async (t) => {
  const config = parseConfig({
    version: 1,
    chains: {
      work: [
        { provider: "main", model: "opus", effort: "high" },
        { provider: "alt", model: "sol", effort: "high" },
      ],
    },
    fallbacks: { [OPUS]: "main/sonnet:high" },
  });
  const s = await start(t, {
    fallbacks: config.fallbacks,
    extra: (pi) => {
      installChain(pi, config);
    },
  });
  await s.h.session.setModel(s.h.runtime.getModel("chain", "work")!);
  const calls = await s.turn("chain turn", "e503", "e503", "e503", "text");
  assert.deepEqual(models(calls), ["main/opus", "main/opus", "main/opus", "alt/sol"]);
  assert.equal(s.h.session.model?.provider, "chain");
  assert.equal(s.engine().state(), undefined);
  assert.ok(
    !s.h.session.sessionManager
      .getBranch()
      .some((entry) => entry.type === "custom" && entry.customType === FALLBACK_ENTRY),
  );
});

async function warmAfterCompaction(t: test.TestContext, alwaysSettle: boolean) {
  const s = await start(t, {
    settings: { cacheWarming: "idle" },
    extra: alwaysSettle ? (pi) => void pi.on("agent_before_settle", () => undefined) : undefined,
  });
  // A full fallback cycle first: fail over, then probe back to the primary.
  await s.turn("hit the limit", "usage", "text");
  s.advance(61);
  await s.turn("probe back", "text");
  assert.equal(s.h.where(), OPUS);
  for (const text of ["two", "three", "four"]) await s.turn(`${text} ${"x".repeat(400)}`, "text");
  s.h.script.splice(0, s.h.script.length, "text");
  await s.h.session.compact();
  assert.ok(s.h.session.sessionManager.getBranch().some((entry) => entry.type === "compaction"));
  // A transient failure that Pi retries itself arms the hook; it must be gone after settle.
  await s.turn("after compaction", "e429", "text");
  assert.equal(s.engine().hooked(), false);
  return { s, status: s.h.session.cacheWarmingStatus };
}

test("cache warming stays scheduled in a compacted session after a fallback cycle", async (t) => {
  const { s, status } = await warmAfterCompaction(t, false);
  assert.equal(s.h.session.extensionRunner?.hasHandlers("agent_before_settle"), false);
  assert.equal(s.h.session.extensionRunner?.hasHandlers("context"), false);
  assert.equal(status?.state, "scheduled", JSON.stringify(status));
});

test("control: a lingering settle hook stops cache warming in a compacted session", async (t) => {
  const { status } = await warmAfterCompaction(t, true);
  assert.equal(status?.state, "inactive");
  assert.equal((status as { reason?: string }).reason, "conversation context changed");
});

test("an abort during the retry backoff sends no further request", async (t) => {
  const s = await start(t, {
    settings: {
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 60_000, provider: { maxRetries: 0 } },
    },
  });
  s.h.script.splice(0, s.h.script.length, "e503", "text");
  const running = s.h.session.prompt("slow retry");
  for (let i = 0; i < 200 && s.h.calls.length < 1; i++) await delay(5);
  await delay(50);
  await s.h.session.abort();
  await running;
  assert.deepEqual(models(s.h.calls), ["main/opus"]);
  assert.equal(s.engine().hooked(), false);
  assert.equal(s.h.users(), 1);
});

test("/chain-status and the footer show the primary, the fallback and the next probe", async (t) => {
  const s = await start(t, {
    probe: 30,
    extra: (pi) => {
      installChain(pi, parseConfig({ version: 1, fallbacks: { [OPUS]: SOL } }), {
        fallbackStatus: (ctx) => engine.status(ctx),
      });
    },
  });
  const engine = {
    status: (ctx: Parameters<ReturnType<typeof installFallback>["status"]>[0]) =>
      s.engine().status(ctx),
  };
  const status = async () => {
    await s.h.session.prompt("/chain-status");
    const entry = s.h.session.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom_message" && e.customType === "model-chain.status");
    return entry?.type === "custom_message" ? String(entry.content) : "";
  };
  assert.match(
    await status(),
    /^Model fallback: main\/opus:high → alt\/sol:high\nOn the primary\./,
  );
  await s.turn("hit the limit", "usage", "text");
  s.advance(10);
  const text = await status();
  assert.match(text, /Model fallback: main\/opus:high → alt\/sol:high/);
  assert.match(text, /On the fallback alt\/sol:high\./);
  assert.match(text, /Next probe of the primary: the first turn after 20 min\./);
  const view = s.engine().view(s.h.session.extensionRunner!.createContext())!;
  assert.equal(
    formatFallbackFooter(view, 1_000_000 + 10 * MINUTE),
    "alt/sol high (fallback for main/opus high · probe in 20 min)",
  );
  assert.equal(
    formatFallbackFooter({ ...view, state: { ...view.state!, exhausted: true } }, 0),
    "alt/sol high (fallback exhausted)",
  );
  assert.equal(
    formatFallbackFooter(
      { primary: OPUS, state: { version: 1, primary: OPUS, failures: 1, exhausted: false } },
      0,
    ),
    "main/opus high (retry 1/2)",
  );
  assert.equal(formatFallbackFooter({ primary: OPUS, fallback: SOL }, 0), undefined);
});
