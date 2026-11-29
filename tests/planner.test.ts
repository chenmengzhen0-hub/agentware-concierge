import test from "node:test";
import assert from "node:assert/strict";
import { RulePlanner } from "../src/planner.ts";
import { MOCK_SHOPS } from "../src/adapters/mockshop.ts";
import { ALEX_TASK, ALEX_RULE_INPUT, mockProfile } from "../src/profiles.ts";

test("default planner restarts research after the forced post-unlock cart verification", async () => {
  const planner = new RulePlanner({ shop: MOCK_SHOPS, profile: mockProfile(), task: ALEX_TASK, ...ALEX_RULE_INPUT });
  const next = await planner.next([{
    action: { type: "verify_cart", domain: "mock.shop", reason: "After unlocking, verify the cart first" },
    gate: "allow", reason: "After unlocking, verify the cart first",
    result: { summary: "Cart is empty and verified", data: { matches: true, lines: [] }, apiCalls: 0, estimatedUsd: 0 }
  }]);
  assert.equal(next?.type, "search");
});
