import test from "node:test";
import assert from "node:assert/strict";
import { ScriptedPlanner } from "../src/planner.ts";

test("default planner restarts research after the forced post-unlock cart verification", async () => {
  const planner = new ScriptedPlanner();
  const next = await planner.next([{
    action: { type: "verify_cart", domain: "mock.shop", reason: "解锁后强制先核对购物车" },
    gate: "allow", reason: "解锁后强制先核对购物车",
    result: { summary: "购物车为空，已核对", data: { matches: true, lines: [] }, apiCalls: 0, estimatedUsd: 0 }
  }]);
  assert.equal(next?.type, "search");
});
