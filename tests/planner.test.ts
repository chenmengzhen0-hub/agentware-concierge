import test from "node:test";
import assert from "node:assert/strict";
import { ScriptedPlanner } from "../src/planner.ts";

test("default planner restarts research after the forced post-unlock cart verification", async () => {
  const planner = new ScriptedPlanner();
  const next = await planner.next([{
    action: { type: "verify_cart", domain: "mock.shop", reason: "After unlocking, verify the cart first" },
    gate: "allow", reason: "After unlocking, verify the cart first",
    result: { summary: "Cart is empty and verified", data: { matches: true, lines: [] }, apiCalls: 0, estimatedUsd: 0 }
  }]);
  assert.equal(next?.type, "search");
});
