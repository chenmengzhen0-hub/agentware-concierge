import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSuggestedAddAction } from "../src/suggest.ts";
import { check, type GatePolicy, type GateState } from "../src/gate.ts";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";

const policy: GatePolicy = { sites: { "mock.shop": { allowedActions: ["search", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout", "stop"] } }, maxSteps: 60 };
const base: GateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: ["cotton"], avoided: ["final sale"], observed: {} };

test("buildSuggestedAddAction picks the first available in-currency variant", () => {
  const observed = { p: { attributes: ["cotton tee"], variants: [
    { id: "v1", available: false, price: 10, currency: "CAD" },
    { id: "v2", available: true, price: 30, currency: "CAD" },
  ] } };
  const action = buildSuggestedAddAction("p", observed, "CAD");
  assert.equal(action?.variantId, "v2");
  assert.equal(action?.unitPrice, 30);
  assert.equal(action?.currency, "CAD");
});

test("buildSuggestedAddAction returns undefined when no available in-currency variant exists", () => {
  const observed = { p: { attributes: ["cotton tee"], variants: [{ id: "v", available: false, price: 30, currency: "CAD" }] } };
  assert.equal(buildSuggestedAddAction("p", observed, "CAD"), undefined);
});

test("a human add from a suggestion still goes through the Gate and is rejected over per-item budget", () => {
  const observed = { p: { attributes: ["cotton tee"], variants: [{ id: "v", available: true, price: 120, currency: "CAD" }] } };
  const action = buildSuggestedAddAction("p", observed, "CAD");
  assert.ok(action);
  const result = check(action!, { ...base, observed, inCart: [] }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /Item price 120 exceeds budget 80/);
});

test("a human add from a suggestion is rejected when it would exceed the cart budget", () => {
  const observed = { p: { attributes: ["cotton tee"], variants: [{ id: "v", available: true, price: 30, currency: "CAD" }] } };
  const action = buildSuggestedAddAction("p", observed, "CAD");
  assert.ok(action);
  const result = check(action!, { ...base, cartTotal: 170, observed, inCart: [] }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /Cart total exceeds budget/);
});

test("recording a suggestion is local-only and never changes the cart", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-suggest-"));
  let shopRequests = 0;
  const adapter = MockShopAdapter.forTest({ cartLines: [], onRequest: () => { shopRequests++; } });
  const observed = { p: { attributes: ["cotton tee"], variants: [{ id: "v", available: true, price: 30, currency: "CAD" }] } };
  const resumeFrom = { step: 1, status: "running" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, observed, cartTotal: 0 };
  const planner = new ScriptedPlanner([
    { type: "suggest_item", site: "mock.shop", domain: "mock.shop", productId: "p", reason: "she may also need this" },
    { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" },
  ]);
  const runner = new Runner({ planner, adapter, runsRoot: root, resumeFrom });
  const state = await runner.run();
  assert.equal(shopRequests, 0);
  assert.equal(state.cartTotal, 0);
  assert.deepEqual(state.cartSnapshot, []);
  assert.deepEqual(state.suggestions, [{ site: "mock.shop", productId: "p", reason: "she may also need this" }]);
});
