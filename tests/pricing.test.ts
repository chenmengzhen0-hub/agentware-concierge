import test from "node:test";
import assert from "node:assert/strict";
import { calculateDeepSeekCost, calculateModelCost, requestReserve } from "../src/pricing.ts";

test("DeepSeek cost prices cache hits, cache misses, and output separately", () => {
  const result = calculateDeepSeekCost({ promptTokens: 1000, cacheHitTokens: 600, cacheMissTokens: 400, completionTokens: 200 }, new Date("2026-11-28T12:00:00Z"));
  assert.equal(result.totalTokens, 1200);
  assert.equal(result.usd, 0.0001818);
  assert.equal(result.costUnknown, false);
});

test("a model without a unit price is reported as cost unknown", () => {
  const result = calculateModelCost("some-unknown-model", { promptTokens: 100, cacheHitTokens: 0, cacheMissTokens: 100, completionTokens: 10 });
  assert.equal(result.costUnknown, true);
  assert.equal(result.usd, 0);
});

test("requestReserve returns a USD ceiling for priced models and only a token ceiling otherwise", () => {
  const priced = requestReserve("deepseek-flash", 1000, 100);
  assert.ok(priced.maxUsd! > 0);
  assert.equal(priced.tokenCeiling, 1000 + 64 + 100);
  const unknown = requestReserve("some-unknown-model", 1000, 100);
  assert.equal(unknown.maxUsd, undefined);
  assert.equal(unknown.tokenCeiling, 1000 + 64 + 100);
});
