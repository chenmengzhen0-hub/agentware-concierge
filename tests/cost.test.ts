import test from "node:test";
import assert from "node:assert/strict";
import { CostTracker } from "../src/cost.ts";

test("cost totals model tokens, upstream calls, and estimated dollars independently", () => {
  const cost = new CostTracker();
  cost.add({ modelTokens: 0, upstreamApiCalls: 1, estimatedUsd: 0.0001 });
  const total = cost.add({ modelTokens: 0, upstreamApiCalls: 2, estimatedUsd: 0.0002 });
  assert.deepEqual(total, { modelTokens: 0, upstreamApiCalls: 3, estimatedUsd: 0.0003 });
});
