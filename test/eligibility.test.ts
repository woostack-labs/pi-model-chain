import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { eligible, quotaExhausted } from "../src/eligibility.ts";
import { LIMIT_ERRORS } from "./fallback-fixture.ts";

const failed = (errorMessage: string) =>
  ({ role: "assistant", stopReason: "error", errorMessage }) as AssistantMessage;

test("provider limits Pi refuses to retry count as quota exhaustion", () => {
  for (const error of Object.values(LIMIT_ERRORS)) {
    assert.equal(quotaExhausted(error), true, error);
    assert.equal(eligible(failed(error)), true, error);
  }
});

test("transient, terminal and unrelated errors are not quota exhaustion", () => {
  for (const error of [
    "",
    "503 service unavailable",
    "429 rate limit exceeded",
    "401 unauthorized",
    '{"error":{"code":"13080"}}',
  ])
    assert.equal(quotaExhausted(error), false, error);
  // A limit wrapped in a terminal status stays terminal.
  assert.equal(eligible(failed(`403 ${LIMIT_ERRORS.ultra}`)), false);
});
