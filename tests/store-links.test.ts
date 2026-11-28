import test from "node:test";
import assert from "node:assert/strict";
// Browser module is plain JavaScript so the exact same validation runs in the UI.
// @ts-expect-error no TypeScript declaration is needed for this small browser module
import { otherWayCardActions, storeUrlAllowed } from "../public/concierge.js";

test("store links reject non-HTTPS and domains outside the selected shop", () => {
  const hosts = ["mock.shop", "demostore.mock.shop"];

  assert.equal(storeUrlAllowed("https://demostore.mock.shop/products/shirt", hosts), true);
  assert.equal(storeUrlAllowed("https://cdn.mock.shop/images/shirt.jpg", hosts), true);
  assert.equal(storeUrlAllowed("http://demostore.mock.shop/products/shirt", hosts), false);
  assert.equal(storeUrlAllowed("https://mock.shop.evil.example/products/shirt", hosts), false);
  assert.equal(storeUrlAllowed("https://evil.example/products/shirt", hosts), false);
});

test("product links reject checkout-only hosts", () => {
  const talaProductHosts = ["wearetala.com", "wearetala.myshopify.com"];

  assert.equal(storeUrlAllowed("https://wearetala.com/products/leggings", talaProductHosts), true);
  assert.equal(storeUrlAllowed("https://shop.app/products/leggings", talaProductHosts), false);
});

test("Other ways cards expose a View on store link and never an Add to cart action", () => {
  const hosts = ["mock.shop", "demostore.mock.shop"];

  const withUrl = otherWayCardActions({ productUrl: "https://demostore.mock.shop/products/tee" }, hosts);
  assert.equal(withUrl.addToCart, false);
  assert.equal(withUrl.viewOnStore, true);

  const badHost = otherWayCardActions({ productUrl: "https://evil.example/products/tee" }, hosts);
  assert.equal(badHost.addToCart, false);
  assert.equal(badHost.viewOnStore, false);

  const noUrl = otherWayCardActions({}, hosts);
  assert.equal(noUrl.addToCart, false);
  assert.equal(noUrl.viewOnStore, false);
});
