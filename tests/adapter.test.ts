import test from "node:test";
import assert from "node:assert/strict";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import type { CartLine, ExpectedCartLine } from "../src/adapters/types.ts";

const expected: ExpectedCartLine = { productId: "gid://p/1", variantId: "gid://v/1", quantity: 1, unitPrice: 42, currency: "CAD" };

test("verify compares variant, quantity, unit price, and currency", async () => {
  for (const changed of [
    { variantId: "gid://v/wrong" }, { quantity: 2 }, { unitPrice: 43 }, { currency: "USD" }
  ] satisfies Partial<CartLine>[]) {
    const adapter = MockShopAdapter.forTest({ cartLines: [{ ...expected, lineId: "line", ...changed }] });
    assert.equal((await adapter.verifyCart(expected)).matches, false);
  }
});

test("a mismatch removes and re-adds once, then reports a second mismatch", async () => {
  const adapter = MockShopAdapter.forTest({
    cartLines: [{ ...expected, lineId: "bad", variantId: "wrong" }],
    afterRepairLines: [{ ...expected, lineId: "still-bad", quantity: 2 }]
  });
  const result = await adapter.verifyAndRepair(expected);
  assert.equal(result.matches, false);
  assert.equal(result.repaired, true);
  assert.equal(result.attempts, 2);
});

test("repair removes only the mismatched target product and preserves other cart lines", async () => {
  const other = { lineId: "other", productId: "gid://p/2", variantId: "gid://v/2", quantity: 1, unitPrice: 12, currency: "CAD" };
  const adapter = MockShopAdapter.forTest({ cartLines: [{ ...expected, lineId: "bad", variantId: "wrong" }, other] });
  await adapter.verifyAndRepair(expected);
  assert.equal((await adapter.readCart()).some((line) => line.lineId === "other"), true);
});

test("verify repair marks its mutation before removing or re-adding", async () => {
  const adapter = MockShopAdapter.forTest({ cartLines: [{ ...expected, lineId: "bad", variantId: "wrong" }] });
  let marked = 0;
  await adapter.verifyAndRepair(expected, undefined, () => marked++);
  assert.ok(marked >= 1);
});

test("out-of-stock target variant is never added", async () => {
  const adapter = MockShopAdapter.forTest({ inventoryAvailable: false });
  await assert.rejects(() => adapter.addToCart(expected), /out of stock/);
  assert.equal((await adapter.readCart()).length, 0);
});

test("prepare_checkout returns a handoff without fetching the checkout URL", async () => {
  const requested: string[] = [];
  const adapter = MockShopAdapter.forTest({ checkoutUrl: "https://checkout.mock.shop/hand-off", onRequest: (url) => requested.push(url) });
  const handoff = await adapter.prepareCheckout();
  assert.equal(handoff.checkoutUrl, "https://checkout.mock.shop/hand-off");
  assert.equal(requested.includes(handoff.checkoutUrl), false);
});

test("mock.shop products keep adapter-returned image and product URLs", async () => {
  const adapter = new MockShopAdapter(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.match(body.query, /featuredImage/);
    assert.match(body.query, /onlineStoreUrl/);
    return Response.json({ data: { products: { nodes: [{
      id: "gid://p/1", title: "Cotton tee", description: "Cotton", productType: "T-shirt", handle: "cotton-tee",
      featuredImage: { url: "https://cdn.mock.shop/tee.jpg" }, onlineStoreUrl: "https://demostore.mock.shop/products/cotton-tee",
      variants: { nodes: [{ id: "gid://v/1", title: "Small / Green", availableForSale: true, price: { amount: "40", currencyCode: "CAD" } }] }
    }] } } });
  });
  const [product] = await adapter.search("cotton tee");
  assert.equal(product?.imageUrl, "https://cdn.mock.shop/tee.jpg");
  assert.equal(product?.productUrl, "https://demostore.mock.shop/products/cotton-tee");
  assert.deepEqual(product?.rating, { value: 3.9, count: 18, note: "demo reviews" });
});

test("mock.shop omits product URL when the adapter returns none", async () => {
  const adapter = new MockShopAdapter(async () => Response.json({ data: { products: { nodes: [{
    id: "gid://p/1", title: "Slides", description: "", productType: "Shoes", handle: "slides", onlineStoreUrl: null,
    featuredImage: { url: "https://cdn.shopify.com/slides.jpg" }, variants: { nodes: [] }
  }] } } }));
  const [product] = await adapter.search("slides");
  assert.equal(product?.productUrl, undefined);
});
