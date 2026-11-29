import test from "node:test";
import assert from "node:assert/strict";
import { RulePlanner } from "../src/planner.ts";
import type { Planner, PlannerFeedback } from "../src/planner.ts";
import type { Action } from "../src/actions.ts";

test("identical offline store data yields identical rule decisions across domains", async () => {
  assert.equal(typeof RulePlanner, "function", "the shared rule planner is available");
  const profile = { required: ["cotton"], avoided: [], currency: "CAD", perItemMax: 50, cartMax: 60 };
  const products = [
    { id: "wrong-size", title: "Cotton T-shirt", description: "", attributes: ["cotton"], variants: [
      { id: "small", title: "S", available: true, currency: "CAD", price: 10 },
    ] },
    { id: "fits", title: "Cotton T-shirt", description: "", attributes: ["cotton"], variants: [
      { id: "medium", title: "M", available: true, currency: "CAD", price: 30 },
    ] },
  ];
  async function run(domain: string) {
    const adapter = {
      shops: [{ domain }],
      async execute(action: Action) {
        assert.equal(action.domain, domain);
        return { summary: "offline fixture", apiCalls: 0, estimatedUsd: 0,
          data: action.type === "search" ? products : action.type === "inspect" ? products.find(p => p.id === action.productId) : undefined };
      },
    };
    const planner: Planner = new RulePlanner({ shop: adapter, profile, task: "cotton T-shirt size M" });
    const history: PlannerFeedback[] = [];
    for (let i = 0; i < 16; i++) {
      const action = await planner.next(history);
      if (!action) break;
      history.push({ action, gate: "allow", reason: "", result: await adapter.execute(action) });
    }
    return history.map(({ action: { domain: _, ...action } }) => action);
  }
  const mock = await run("mock.shop");
  const real = await run("wearetala.myshopify.com");
  assert.deepEqual(mock, real);
  assert.deepEqual(mock.map(a => a.type), ["search", "inspect", "read_reviews", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout"]);
  const pick = mock.find(a => a.type === "add_cart");
  assert.equal(pick?.productId, "fits");
  assert.equal(pick?.variantId, "medium");
});
