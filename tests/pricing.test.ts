import test from "node:test";
import assert from "node:assert/strict";
import { calculateDeepSeekCost } from "../src/pricing.ts";

test("DeepSeek cost prices cache hits, cache misses, and output separately", () => {
  const result = calculateDeepSeekCost({ promptTokens: 1000, cacheHitTokens: 600, cacheMissTokens: 400, completionTokens: 200 }, new Date("2026-11-28T12:00:00Z"));
  assert.equal(result.totalTokens, 1200);
  assert.equal(result.usd, 0.0001818);
});
