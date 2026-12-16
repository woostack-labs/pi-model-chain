import assert from "node:assert/strict";
import test from "node:test";
import { fingerprint, parseConfig } from "../src/config.ts";
import { serializeConfig } from "../src/store.ts";

const target = { provider: "operator-provider", model: "exact/model-id", effort: "off" };
test("operator configuration is finite, exact, secret-free and versioned", () => {
  const parsed = parseConfig({ version: 1, chains: { work: [target] } });
  assert.deepEqual(parsed.chains.work, [target]);
  assert.equal(
    fingerprint(parsed.chains.work),
    fingerprint(
      parseConfig({
        chains: {
          work: [{ effort: "off", model: "exact/model-id", provider: "operator-provider" }],
        },
        version: 1,
      }).chains.work,
    ),
  );
  for (const invalid of [
    null,
    {},
    { version: 2, chains: { work: [target] } },
    { version: 1, chains: {} },
    { version: 1, chains: { work: [] } },
    { version: 1, chains: { "../work": [target] } },
    { version: 1, chains: { work: [{ ...target, effort: "auto" }] } },
    { version: 1, chains: { work: [{ ...target, model: "*" }] } },
    { version: 1, chains: { work: [{ ...target, provider: "" }] } },
    { version: 1, chains: { work: [{ ...target, apiKey: "forbidden" }] } },
    {
      version: 1,
      chains: { work: [target, { effort: "off", model: target.model, provider: target.provider }] },
    },
    { version: 1, chains: { work: [target] }, enabled: true },
    { version: 1, chains: { work: [target] }, probeIntervalMinutes: -1 },
    { version: 1, chains: { work: [target] }, probeIntervalMinutes: 1.5 },
    { version: 1, chains: { work: [target] }, probeIntervalMinutes: "60" },
  ])
    assert.throws(() => parseConfig(invalid));
});

test("probeIntervalMinutes is optional, whole minutes and survives a save", () => {
  assert.equal(
    parseConfig({ version: 1, chains: { work: [target] } }).probeIntervalMinutes,
    undefined,
  );
  for (const minutes of [0, 15, 60]) {
    const parsed = parseConfig({
      version: 1,
      chains: { work: [target] },
      probeIntervalMinutes: minutes,
    });
    assert.equal(parsed.probeIntervalMinutes, minutes);
    assert.deepEqual(parseConfig(JSON.parse(serializeConfig(parsed))), parsed);
  }
});
