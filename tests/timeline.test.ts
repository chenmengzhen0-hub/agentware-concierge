import test from "node:test";
import assert from "node:assert/strict";
// Browser module is intentionally plain JavaScript.
// @ts-expect-error no declaration file for the browser module
import { englishReason, timelineMessage } from "../public/concierge.js";

test("the web console shows Press Unlock for a shared CLI emergency stop", () => {
  assert.equal(
    englishReason("You pressed Emergency stop. Nothing was bought; the cart has: nothing. Run npm run unlock to continue this task.", ""),
    "You pressed Emergency stop. Nothing was bought; the cart has: nothing. Press Unlock to continue this task.",
  );
});
import { check } from "../src/gate.ts";

const products = new Map([["gid://shopify/Product/1", { title: "Women's tee", variants: [{ id: "gid://shopify/ProductVariant/2", title: "S / Olive" }] }]]);

test("inspect titles come from the entry, observed product, or older searches", () => {
  const entry = { action: "inspect", params: { domain: "mock.shop", productId: "gid://shopify/ProductVariant/2" } };
  const history = [
    { action: "search", params: { domain: "mock.shop" }, result: [...products].map(([id, product]) => ({ id, ...product })) },
    { action: "search", params: { domain: "mock.shop" }, result: [{ id: "other", title: "Other item" }] },
  ];
  const context = { timeline: history, state: { candidates: history[1]!.result } };
  assert.equal(timelineMessage(entry, new Map(), context), "Checking Women's tee: material, sizes, price.");
  const observed = { ...context, state: { observed: { [entry.params.productId]: { title: "Observed tee" } } } };
  assert.equal(timelineMessage(entry, new Map(), observed), "Checking Observed tee: material, sizes, price.");
  assert.equal(timelineMessage({ ...entry, result: { title: "Inspected tee" } }, new Map(), observed), "Checking Inspected tee: material, sizes, price.");
  assert.equal(timelineMessage(entry), "Checking a product: material, sizes, price.");
});

test("cart Gate denials say what failed without leaking internal IDs", () => {
  const [productId, variantId] = ["gid://shopify/Product/1", "gid://shopify/ProductVariant/2"];
  const action = { type: "add_cart" as const, site: "mock.shop" as const, domain: "mock.shop", productId, variantId, quantity: 1, unitPrice: 40, currency: "CAD", reason: "add" };
  const variant = { id: variantId, price: 40, currency: "CAD", available: true };
  const base = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 50, cartMax: 60, currency: "CAD", required: ["cotton"], avoided: ["wool"] };
  const cases = [
    { attrs: ["polyester"], expected: /never mentions "cotton"/ },
    { attrs: ["polyester body; cotton lining"], expected: /"cotton" appears only as a secondary material/ },
    { attrs: ["60% cotton, 40% polyester"], expected: /"cotton" appears only in a blend/ },
    { attrs: ["100% cotton", "60% cotton, 40% polyester"], expected: /"cotton" is affirmed in one place but negated or blended elsewhere/ },
    { attrs: ["cotton-free"], expected: /"cotton" is only mentioned in a negated form/ },
    { attrs: ["100% cotton", "wool"], expected: /wool/ },
    { attrs: ["100% cotton"], state: { perItemMax: 30 }, expected: /40.*30.*per-item budget/ },
    { attrs: ["100% cotton"], state: { cartTotal: 30 }, expected: /70.*60.*budget/ },
    { attrs: ["100% cotton"], state: { currency: "GBP" }, expected: /CAD.*GBP/ },
    { attrs: ["100% cotton"], variant: { available: false }, expected: /out of stock/ },
    { attrs: ["100% cotton"], state: { inCart: [variantId] }, expected: /already in your cart/ },
    { attrs: [], state: { observed: {} }, expected: /hadn't checked/ },
    { attrs: ["100% cotton"], variant: { id: "different" }, expected: /doesn't belong/ },
    { attrs: ["100% cotton"], variant: { price: 20 }, expected: /verified.*CAD 20/ },
  ];
  for (const item of cases) {
    const result = check(action, { ...base, observed: { [productId]: { variants: [{ ...variant, ...item.variant }], attributes: item.attrs } }, ...item.state }, { maxSteps: 60, sites: { "mock.shop": { allowedActions: ["add_cart"] } } });
    assert.equal(result.kind, "deny");
    const message = timelineMessage({ action: action.type, params: action, gate: result.kind, reason: result.reason }, products);
    assert.match(message, item.expected);
    assert.doesNotMatch(message, /did not meet the requirement|gid:\/\//);
  }
});

test("timeline messages are plain language and never expose shop ids or machine structures", () => {
  const entries = [
    { action: "search", params: { query: "cotton tee", site: "TALA" }, reason: "search" },
    { action: "inspect", params: { productId: "gid://shopify/Product/1", site: "TALA" }, reason: "inspect" },
    { action: "data_sweep", params: { productId: "gid://shopify/Product/1", confirmedCount: 0 }, reason: "units_and_currency=none, dates_and_times=none" },
    { action: "data_sweep", params: { productId: "gid://shopify/Product/1", confirmedCount: 1 }, reason: "units_and_currency=issue" },
    { action: "flag_data_issue", gate: "deny", params: { productId: "gid://shopify/Product/1" }, reason: "evidence is not a verbatim excerpt of product gid://shopify/Product/1" },
    { action: "add_cart", params: { productId: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/2", currency: "CAD", unitPrice: 40 }, reason: "add" },
    { action: "verify_cart", adapterSummary: "Cart matches strict verification", params: {} },
    { action: "verify_cart", adapterSummary: "variantId=gid://shopify/ProductVariant/2 { mismatch }", params: {} },
    { action: "prepare_checkout", params: {} },
    { action: "stop", params: {}, reason: "TALA, AYBL, and mock.shop had no sports bras for searches 'sports bra' and 'support bra'. Try another shop." },
    { action: "add_cart", gate: "deny", params: { productId: "gid://shopify/Product/1" }, reason: "Avoided attribute wool" },
  ];
  const messages = entries.map((entry) => timelineMessage(entry, products)).filter(Boolean);
  assert.equal(messages.length, entries.length - 1, "denied data flags stay in Audit only");
  assert.ok(messages.includes("Checked this listing's details for mistakes — none found."));
  assert.ok(messages.includes("Found 1 problem in this listing's details — I won't rely on it."));
  assert.ok(messages.some((message) => message.includes("TALA, AYBL, and mock.shop had no sports bras")));
  for (const message of messages) {
    assert.doesNotMatch(message, /gid:\/\//);
    assert.doesNotMatch(message, /=/);
    assert.doesNotMatch(message, /\{/);
  }
});

test("timeline shows follow-up no-result text verbatim and never calls a stopped handoff ready", () => {
  assert.equal(timelineMessage({ action: "prepare_checkout", gate: "deny", reason: "Couldn't find 浅一点 on these shops. Your cart is unchanged: Women's T-shirt." }), "Couldn't find 浅一点 on these shops. Your cart is unchanged: Women's T-shirt.");
  assert.equal(timelineMessage({ action: "prepare_checkout", gate: "stop", reason: "Emergency stop is on" }), "Emergency stop is on");
});
