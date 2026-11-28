import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShopMcpAdapter, SHOP_MCP_ALLOWED_TOOLS } from "../src/adapters/shopmcp.ts";
import { appendAudit, writeState, writeStopReport } from "../src/audit.ts";

test("tools/list may advertise complete_checkout but the adapter can only call its explicit allowlist", async () => {
  const called: string[] = [];
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [...SHOP_MCP_ALLOWED_TOOLS, "complete_checkout"].map((name) => ({ name })) } });
    called.push(request.params.name);
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { products: [] } } });
  };
  const adapter = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake);
  await adapter.execute({ type: "search", site: "TALA", domain: "wearetala.myshopify.com", query: "leggings", reason: "test" });
  assert.deepEqual(called, ["search_catalog"]);
  assert.equal(called.includes("complete_checkout"), false);
});

test("audit, state and stop report redact cart, checkout and tokenized handoff values", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-redact-"));
  const secret = "secret-token-123456";
  const url = `https://shop.app/checkout?token=${secret}`;
  await appendAudit(root, { timestamp: "now", step: 1, channel: "官方接口", action: "prepare_checkout", params: { cartId: secret, continue_url: url }, reason: "test", gate: "allow", adapterSummary: url, stepCost: { modelTokens: 0, upstreamApiCalls: 1, estimatedUsd: 0 }, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 1, estimatedUsd: 0 } });
  await writeState(root, { checkoutId: secret, checkoutUrl: url });
  await writeStopReport(root, { step: 1, reason: url, completed: [], cart: [{ lineId: secret, productId: "p", variantId: "v", quantity: 1, unitPrice: 1, currency: "GBP" }], uncertain: [] });
  for (const name of ["audit.jsonl", "state.json", "stop-report.md"]) assert.equal((await readFile(join(root, name), "utf8")).includes(secret), false, name);
});

test("cart readback treats official numeric GBP amounts as minor units and reuses continue_url", async () => {
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: ["create_cart", "get_cart"].map((name) => ({ name })) } });
    if (request.params.name === "create_cart") return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { cart: { id: "cart-secret", continue_url: "https://shop.app/cart/token-secret" } } } });
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { cart: { id: "cart-secret", continue_url: "https://shop.app/cart/token-secret", line_items: [{ id: "line-secret", quantity: 1, item: { id: "variant-1" }, unit_price: 2940, currency: "GBP" }] } } } });
  };
  const adapter = new ShopMcpAdapter("AYBL", "abulfit.myshopify.com", fake);
  const expected = { productId: "product-1", variantId: "variant-1", quantity: 1, unitPrice: 29.4, currency: "GBP" };
  await adapter.addToCart(expected);
  assert.equal((await adapter.verifyAndRepair(expected)).matches, true);
  assert.deepEqual(await adapter.prepareCheckout(), { checkoutUrl: "https://shop.app/cart/token-secret" });
  await assert.rejects(() => adapter.addToCart(expected), /only one cart/);
});

test("Shop MCP products keep image and product URL fields from the recorded response shape", async () => {
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "search_catalog" }] } });
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { catalog: { products: [{
      id: "p1", title: "Leggings", description: "Soft", seller: { domain: "abulfit.myshopify.com" },
      media: [{ url: "https://cdn.shopify.com/leggings.jpg" }],
      variants: [{ id: "v1", title: "S", available: true, price: { amount: 2940, currency: "GBP" }, url: "https://aybl.com/products/leggings" }]
    }] } } } });
  };
  const [product] = await new ShopMcpAdapter("AYBL", "abulfit.myshopify.com", fake).search("leggings");
  assert.equal(product?.imageUrl, "https://cdn.shopify.com/leggings.jpg");
  assert.equal(product?.productUrl, "https://aybl.com/products/leggings");
});
