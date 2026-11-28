import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import type { SiteAdapter } from "../src/adapters/types.ts";
import type { ObservedProduct } from "../src/gate.ts";

const profile = { required: ["cotton"], avoided: ["final sale", "men's"], currency: "CAD", perItemMax: 80, cartMax: 180 };

test("one full run keeps an over-budget other-way card informational: add_cart is called exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-other-ways-"));
  const inner = MockShopAdapter.forTest({ cartLines: [] });
  let addCartCalls = 0;
  const adapter: SiteAdapter = {
    id: inner.id, channelLabel: inner.channelLabel,
    cartRef: () => inner.cartRef(), restoreCart: (ref) => { inner.restoreCart(ref); },
    async execute(action, signal, markMutationSent) {
      if (action.type === "add_cart") addCartCalls += 1;
      return inner.execute(action, signal, markMutationSent);
    },
    verifyAndRepair: (expected, signal, markMutationSent) => inner.verifyAndRepair(expected, signal, markMutationSent),
    readCart: (signal) => inner.readCart(signal),
    prepareCheckout: (signal) => inner.prepareCheckout(signal),
  };
  const observed: Record<string, ObservedProduct> = {
    chosen: { attributes: ["organic cotton tee"], site: "mock.shop", variants: [{ id: "chosen-v", available: true, price: 40, currency: "CAD", title: "Small / Green" }] },
    full: { attributes: ["100% cotton tee"], site: "mock.shop", variants: [{ id: "full-v", available: true, price: 84, currency: "CAD", title: "Small / Green" }] },
  };
  const resumeFrom = {
    step: 1, status: "running" as const, stopped: false,
    cartSnapshot: [], candidates: [], dataIssues: [],
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 },
    observed, cartTotal: 0,
  };
  const planner = new ScriptedPlanner([
    { type: "add_cart", site: "mock.shop", domain: "mock.shop", productId: "chosen", variantId: "chosen-v", quantity: 1, unitPrice: 40, currency: "CAD", reason: "main pick" },
    { type: "verify_cart", site: "mock.shop", domain: "mock.shop", productId: "chosen", reason: "verify after add" },
    { type: "prepare_checkout", site: "mock.shop", domain: "mock.shop", reason: "handoff" },
  ]);
  const runner = new Runner({ planner, adapter, runsRoot: root, resumeFrom, profile });
  const state = await runner.run();

  assert.equal(state.status, "waiting_for_human");
  assert.equal(addCartCalls, 1);
  const overBudget = state.recommendation?.otherWays?.filter((way) => way.overBudget) ?? [];
  assert.ok(overBudget.length >= 1, "expected an over-budget other-way card");
  assert.equal(overBudget[0]!.kind, "step_up");
});
