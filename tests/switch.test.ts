import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import { buildSuggestedAddAction } from "../src/suggest.ts";
import { check, type GatePolicy, type GateState } from "../src/gate.ts";

const policy: GatePolicy = { sites: { "mock.shop": { allowedActions: ["search", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout", "stop"] } }, maxSteps: 60 };
const base: GateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: ["cotton"], avoided: ["final sale"], observed: {} };

test("an over-budget switch is denied by the Gate", () => {
  const observed = { p2: { attributes: ["cotton tee"], variants: [{ id: "v2", available: true, price: 120, currency: "CAD" }] } };
  const action = buildSuggestedAddAction("p2", observed, "CAD");
  assert.ok(action);
  const result = check(action!, { ...base, observed }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /exceeds budget/);
});

test("a switch removes the original, adds the new one, verifies, then hands off", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-switch-"));
  const adapter = MockShopAdapter.forTest({
    cartLines: [{ lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPrice: 40, currency: "CAD" }],
  });
  const observed = {
    p1: { attributes: ["cotton tee"], variants: [{ id: "v1", available: true, price: 40, currency: "CAD" }] },
    p2: { attributes: ["cotton tee"], variants: [{ id: "v2", available: true, price: 30, currency: "CAD" }] },
  };
  const resumeFrom = {
    step: 5, status: "stopped" as const, stopped: true,
    cartSnapshot: [{ lineId: "l1", productId: "p1", variantId: "v1", quantity: 1, unitPrice: 40, currency: "CAD" }],
    candidates: [], dataIssues: [],
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 },
    observed, cartTotal: 40, inCart: ["v1"],
  };
  const planner = new ScriptedPlanner([
    { type: "remove_cart", site: "mock.shop", domain: "mock.shop", productId: "p1", lineIds: ["l1"], reason: "switch: remove original" },
    { type: "add_cart", site: "mock.shop", domain: "mock.shop", productId: "p2", variantId: "v2", quantity: 1, unitPrice: 30, currency: "CAD", reason: "switch: add new" },
    { type: "verify_cart", site: "mock.shop", domain: "mock.shop", productId: "p2", reason: "switch: verify" },
    { type: "prepare_checkout", site: "mock.shop", domain: "mock.shop", reason: "switch: handoff" },
  ]);
  const runner = new Runner({ planner, adapter, runsRoot: root, resumeFrom });
  const state = await runner.run();
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(audit.map((entry) => entry.action), ["remove_cart", "add_cart", "verify_cart", "prepare_checkout"]);
  assert.equal(state.status, "waiting_for_human");
  assert.deepEqual((await adapter.readCart()).map((line) => line.variantId), ["v2"]);
  // the runner also rebuilt the recommendation card around the new pick
  assert.ok(state.recommendation);
  assert.equal(state.recommendation.options.some((option) => option.productId === "p1"), true);
});
