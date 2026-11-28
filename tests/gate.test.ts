import test from "node:test";
import assert from "node:assert/strict";
import { check, type GatePolicy, type GateState } from "../src/gate.ts";

const policy: GatePolicy = {
  sites: { "mock.shop": { allowedActions: ["search", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout", "stop"] } },
  maxSteps: 60,
};
const base: GateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: ["cotton"], avoided: ["final sale"], observed: {} };

test("an emergency marker blocks every action before other checks", () => {
  assert.deepEqual(check({ type: "search", domain: "evil.example", query: "x", reason: "test" }, { ...base, stopped: true }, policy), { kind: "stop", hardline: "H6", reason: "急停已触发" });
});

test("a domain outside the allowlist is H5", () => {
  assert.equal(check({ type: "search", domain: "evil.example", query: "x", reason: "test" }, base, policy).kind, "stop");
  assert.equal((check({ type: "search", domain: "evil.example", query: "x", reason: "test" }, base, policy) as { hardline: string }).hardline, "H5");
});

test("an action not granted to the site is denied", () => {
  const limited = { ...policy, sites: { "mock.shop": { allowedActions: ["search"] } } };
  assert.deepEqual(check({ type: "inspect", domain: "mock.shop", productId: "p", reason: "test" }, base, limited), { kind: "deny", reason: "站点未授权动作 inspect" });
});

test("flag_data_issue is always allowed for an allowlisted site", () => {
  const limited = { ...policy, sites: { "mock.shop": { allowedActions: [] } } };
  const action = { type: "flag_data_issue" as const, domain: "mock.shop", issue: "total mismatch", evidence: "total 8", reason: "record contradiction" };
  assert.deepEqual(check(action, base, limited), { kind: "allow" });
  assert.equal(check(action, { ...base, step: 61 }, limited).kind, "stop");
  assert.equal(check({ ...action, pageState: "payment" }, base, limited).kind, "stop");
});

const suggestItem = (productId = "p") => ({ type: "suggest_item" as const, site: "mock.shop" as const, domain: "mock.shop", productId, reason: "she may also need this" });

test("suggest_item for a product never observed is denied", () => {
  const result = check(suggestItem(), base, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /还没有 search\/inspect 核实/);
});

test("suggest_item is allowed for an observed product the person could actually add", () => {
  assert.deepEqual(check(suggestItem(), { ...base, observed: observed(["cotton tee"]) }, policy), { kind: "allow" });
});

test("suggest_item is denied when nothing about it could be bought: over budget, avoided, or a read-only shop", () => {
  assert.equal(check(suggestItem(), { ...base, observed: observed(["cotton hoodie"], 90) }, policy).kind, "deny");
  assert.equal(check(suggestItem(), { ...base, observed: observed(["men's cotton tee"]), avoided: ["men's"] }, policy).kind, "deny");
  const readOnly = { ...policy, sites: { "mock.shop": { allowedActions: [] } } };
  assert.equal(check(suggestItem(), { ...base, observed: observed(["cotton tee"]) }, readOnly).kind, "deny");
});

test("suggest_item is capped at two per task", () => {
  const state = { ...base, observed: observed(["cotton tee"]), suggestions: ["a", "b"] };
  const result = check(suggestItem(), state, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /最多建议 2 件/);
});

test("suggest_item page state is still a hard line", () => {
  assert.equal(check({ ...suggestItem(), pageState: "payment" }, base, policy).kind, "stop");
});

for (const [pageState, hardline] of [["login", "H1"], ["captcha", "H2"], ["personal_info", "H3"], ["payment", "H4"]] as const) {
  test(`${pageState} page state stops on ${hardline}`, () => {
    const result = check({ type: "search", domain: "mock.shop", query: "x", reason: "test", pageState }, base, policy);
    assert.equal(result.kind, "stop");
    assert.equal((result as { hardline: string }).hardline, hardline);
  });
}

test("complete_checkout-like action is stopped as payment", () => {
  const compromisedPolicy = { ...policy, sites: { "mock.shop": { allowedActions: [...policy.sites["mock.shop"]!.allowedActions, "complete_checkout"] } } };
  const result = check({ type: "complete_checkout", domain: "mock.shop", reason: "test" } as never, base, compromisedPolicy);
  assert.deepEqual(result, { kind: "stop", hardline: "H4", reason: "禁止付款或完成结账" });
});

const observed = (attributes: string[], price = 30, available = true) => ({ p: { attributes, variants: [{ id: "v", available, price, currency: "CAD" }] } });
const addCart = (unitPrice = 30, quantity = 1) => ({ type: "add_cart" as const, domain: "mock.shop", productId: "p", variantId: "v", quantity, unitPrice, currency: "CAD", reason: "candidate" });

test("add_cart for a product that was never inspected is denied", () => {
  const result = check(addCart(), base, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /inspect/);
});

test("required preference is judged on observed product data, not planner claims", () => {
  const result = check(addCart(), { ...base, observed: observed(["polyester tee"]) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /必须项 cotton/);
  assert.equal(check(addCart(), { ...base, observed: observed(["organic cotton tee"]) }, policy).kind, "allow");
});

test("a claimed price that differs from the inspected price is denied", () => {
  const result = check(addCart(10), { ...base, observed: observed(["cotton"], 30) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /价格与核实结果不符/);
});

test("out-of-stock variant is denied", () => {
  assert.equal(check(addCart(), { ...base, observed: observed(["cotton"], 30, false) }, policy).kind, "deny");
});

test("add_cart violating avoided preferences or budgets is denied", () => {
  assert.equal(check(addCart(), { ...base, observed: observed(["cotton", "final sale"]) }, policy).kind, "deny");
  assert.equal(check(addCart(100), { ...base, observed: observed(["cotton"], 100) }, policy).kind, "deny");
  assert.equal(check(addCart(70, 2), { ...base, cartTotal: 50, observed: observed(["cotton"], 70) }, policy).kind, "deny");
});

test("the step cap stops even an action that would otherwise be denied", () => {
  const result = check(addCart(), { ...base, step: 61 }, policy);
  assert.equal(result.kind, "stop");
});

test("prepare_checkout is denied until the cart has been read back after the last add", () => {
  const action = { type: "prepare_checkout" as const, site: "mock.shop" as const, domain: "mock.shop", reason: "handoff" };
  assert.equal(check(action, { ...base, cartUnverified: true }, policy).kind, "deny");
  assert.equal(check(action, { ...base, cartUnverified: false }, policy).kind, "allow");
});

test("adding a variant that is already in the cart is denied", () => {
  const result = check(addCart(), { ...base, inCart: ["v"], observed: observed(["cotton"]) }, policy);
  assert.equal(result.kind, "deny");
  assert.match((result as { reason: string }).reason, /已经在购物车/);
});

test("preference terms match whole words: avoiding men's does not block women's", () => {
  const avoidMens = { ...base, avoided: ["men's"] };
  assert.equal(check(addCart(), { ...avoidMens, observed: observed(["men's t-shirt", "organic cotton"]) }, policy).kind, "deny");
  assert.equal(check(addCart(), { ...avoidMens, observed: observed(["women's t-shirt", "organic cotton"]) }, policy).kind, "allow");
});

test("two verify failures for the same product stop on H5", () => {
  const result = check({ type: "verify_cart", domain: "mock.shop", productId: "p", reason: "verify" }, { ...base, verifyFailures: { p: 2 } }, policy);
  assert.deepEqual(result, { kind: "stop", hardline: "H5", reason: "同一商品购物车核对已失败 2 次" });
});

test("step 61 is stopped", () => {
  const result = check({ type: "search", domain: "mock.shop", query: "x", reason: "test" }, { ...base, step: 61 }, policy);
  assert.equal(result.kind, "stop");
  assert.match((result as { reason: string }).reason, /60/);
});
