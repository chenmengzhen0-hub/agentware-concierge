import test from "node:test";
import assert from "node:assert/strict";
// Browser module is intentionally plain JavaScript.
// @ts-expect-error no declaration file for the browser module
import { timelineMessage } from "../public/concierge.js";

const products = new Map([["gid://shopify/Product/1", { title: "Women's tee", variants: [{ id: "gid://shopify/ProductVariant/2", title: "S / Olive" }] }]]);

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
  assert.match(timelineMessage({ action: "prepare_checkout", gate: "stop", reason: "Emergency stop is on" }) ?? "", /^I stopped:/);
});
