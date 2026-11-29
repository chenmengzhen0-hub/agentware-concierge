import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error no declaration file for the browser module
import { catalogOf, findProduct, timelineMessage } from "../public/concierge.js";

// Moonny 11-29: "Other options I considered" and Concierge notes showed gid://shopify/p/... and ProductVariant ids.
const data = { state: {
  candidates: [{ id: "gid://shopify/p/last", title: "Last search hit", variants: [] }],
  catalog: {
    "gid://shopify/p/early": { id: "gid://shopify/p/early", site: "wearetala.myshopify.com", title: "DayFlex Bandeau Sports Bra - Light Moss", images: ["https://cdn.shopify.com/a.jpg", "https://cdn.shopify.com/b.jpg"], productUrl: "https://wearetala.com/products/x", variants: [{ id: "gid://shopify/ProductVariant/1", title: "S", available: true, price: 29.4, currency: "GBP" }] },
  },
} };

test("products from earlier searches and the other shop are found by product or variant id", () => {
  assert.equal(catalogOf(data).size, 2);
  assert.equal(findProduct(data, "gid://shopify/p/early")?.title, "DayFlex Bandeau Sports Bra - Light Moss");
  assert.equal(findProduct(data, "gid://shopify/ProductVariant/1")?.title, "DayFlex Bandeau Sports Bra - Light Moss");
  assert.equal(findProduct(data, "gid://shopify/p/last")?.title, "Last search hit");
  assert.equal(findProduct(data, "gid://shopify/p/unknown"), undefined);
});

test("timeline lines never print a shop id as a name", () => {
  const line = timelineMessage({ action: "inspect", gate: "allow", params: { productId: "gid://shopify/p/never-seen", site: "TALA", domain: "wearetala.myshopify.com" } }, new Map(), { state: data.state, timeline: [] });
  assert.doesNotMatch(String(line), /gid:\/\//);
});
