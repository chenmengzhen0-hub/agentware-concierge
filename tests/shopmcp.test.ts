import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShopMcpAdapter, SHOP_MCP_ALLOWED_TOOLS } from "../src/adapters/shopmcp.ts";
import { appendAudit, writeState, writeStopReport } from "../src/audit.ts";
import { Runner } from "../src/runner.ts";
import { RulePlanner } from "../src/rule-planner.ts";

test("Runner omits Size from the official hats search while retaining shop and price filters", async () => {
  const filters: any[] = [];
  const adapter = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ result: { tools: [{ name: "search_catalog" }] } });
    filters.push(request.params.arguments.catalog.filters);
    return Response.json({ result: { structuredContent: { products: [] } } });
  });
  const task = "帽子";
  const profile = { size: "S", required: [], avoided: [], currency: "GBP", perItemMax: 45, cartMax: 80 };
  const planner = new RulePlanner({ shop: adapter, task, profile });
  await new Runner({ planner, adapter, profile, mode: "real", taskContext: task,
    runsRoot: await mkdtemp(join(tmpdir(), "concierge-hats-")) }).run();
  assert.deepEqual(filters, [{ shops: ["wearetala.myshopify.com"], price: { max: 4500 } }]);
});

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
});

// Moonny 11-29 "运动T恤 运动裤套装": the trousers' add threw "only one cart", was shown as added, and verify only checked the tee.
test("a set goes into one cart: the second item is added with update_cart keeping the first, and verify checks every line", async () => {
  let lines: any[] = [];
  const updates: any[] = [];
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: ["create_cart", "get_cart", "update_cart"].map((name) => ({ name })) } });
    const args = request.params.arguments;
    const asLines = (items: any[]) => items.map((li: any, i: number) => ({ id: `line-${i}`, quantity: li.quantity, item: { id: li.item.id }, unit_price: li.item.id === "tee-s" ? 1800 : 2950, currency: "GBP" }));
    if (request.params.name === "create_cart") lines = asLines(args.cart.line_items);
    if (request.params.name === "update_cart") { updates.push(args.cart.line_items); lines = asLines(args.cart.line_items); }
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { cart: { id: "cart-1", continue_url: "https://shop.app/cart/c1", line_items: lines } } } });
  };
  const adapter = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake);
  const tee = { type: "add_cart", site: "TALA", domain: "wearetala.myshopify.com", productId: "tee", variantId: "tee-s", quantity: 1, unitPrice: 18, currency: "GBP", reason: "top" } as any;
  const legging = { ...tee, productId: "legging", variantId: "legging-s", unitPrice: 29.5, reason: "trousers" };
  assert.match((await adapter.execute(tee)).summary, /Created the cart/);
  assert.match((await adapter.execute(legging)).summary, /same cart/);
  assert.deepEqual(updates[0].map((li: any) => li.item.id), ["tee-s", "legging-s"]);
  const verified = await adapter.execute({ type: "verify_cart", site: "TALA", domain: "wearetala.myshopify.com", reason: "check" } as any);
  assert.equal(verified.summary, "Cart matches strict verification");
  const resumed = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake);
  resumed.restoreCart(adapter.cartRef());
  const verify = { type: "verify_cart", site: "TALA", domain: tee.domain, reason: "check" } as const;
  const remove = { type: "remove_cart", site: "TALA", domain: tee.domain, reason: "You removed Tee", productId: "tee", lineIds: ["line-0"] } as const;
  await resumed.execute({ ...remove, lineIds: ["line-0"] });
  assert.deepEqual(updates[1], [{ item: { id: "legging-s" }, quantity: 1 }]);
  assert.equal((await resumed.execute(verify)).summary, "Cart matches strict verification");
  await resumed.execute({ ...remove, productId: "legging", lineIds: ["line-0"] });
  assert.deepEqual(updates[2], []);
  assert.equal((await resumed.execute(verify)).summary, "Cart matches strict verification");
  lines = null as any; // an inaccessible/malformed cart is not a verified empty cart
  await assert.rejects(resumed.execute(verify), /did not return the cart items/);
  // Restore the first line to check that the original adapter notices a dropped second line.
  lines = [{ id: "line-0", quantity: 1, item: { id: "tee-s" }, unit_price: 1800 }];
  lines = lines.filter((line) => line.item.id === "tee-s"); // the shop silently dropped the trousers
  const mismatch = await adapter.execute({ type: "verify_cart", site: "TALA", domain: "wearetala.myshopify.com", reason: "check" } as any);
  assert.match(mismatch.summary, /does not match/);
});

// Moonny 11-29: search showed Light Moss / S, inspect came back Shadow Black / XS (get_product's default selection),
// so adding S was denied as "variant does not belong to the verified product".
test("inspect asks get_product for the colour and size the search hit had, and keeps the searched S variant", async () => {
  const getProductArgs: any[] = [];
  const variant = (id: string, color: string, size: string, available = true) => ({ id, title: `Bra - ${color}`, options: [{ name: "Color", label: color }, { name: "Size", label: size }], availability: { available }, price: { amount: 2940, currency: "GBP" } });
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "search_catalog" }, { name: "get_product" }] } });
    if (request.params.name === "search_catalog") return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { catalog: { products: [{ id: "p1", title: "Bra - Light Moss", seller: { domain: "wearetala.myshopify.com" }, variants: [variant("v-moss-s", "Light Moss", "S")] }] } } } });
    const args = request.params.arguments.catalog; getProductArgs.push(args);
    const size = args.selected?.find((o: any) => o.name === "Size")?.label ?? "XS", color = args.selected?.find((o: any) => o.name === "Color")?.label ?? "Shadow Black";
    const options = [{ name: "Color", values: [{ label: "Shadow Black" }, { label: "Light Moss" }] }, { name: "Size", values: ["XS", "S", "M"].map((label) => ({ label, available: true })) }];
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { product: { id: "p1", title: `Bra - ${color}`, seller: { domain: "wearetala.myshopify.com" }, options, selected: [{ name: "Color", label: color }, { name: "Size", label: size }], variants: [variant(`v-${color === "Light Moss" ? "moss" : "black"}-${size.toLowerCase()}`, color, size)] } } } });
  };
  const adapter = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake);
  await adapter.search("sports bra");
  const product = await adapter.inspect("p1");
  assert.deepEqual(getProductArgs[0].selected, [{ name: "Color", label: "Light Moss" }, { name: "Size", label: "S" }]);
  assert.deepEqual(getProductArgs[0].preferences, ["Size", "Color"]);
  assert.ok(product.variants.some((v) => v.id === "v-moss-s" && v.available), "the searched S variant is part of the verified product");
  assert.equal(product.variants.some((v) => /Size: XS/.test(v.title)), false);
  // A product inspected without a prior search still asks for size S, not the shop's default XS.
  await new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake).inspect("p1");
  assert.deepEqual(getProductArgs[1].selected, [{ name: "Size", label: "S" }]);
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

test("Shop MCP search keeps same-merchant sports bra hits regardless of title category", async () => {
  const domain = "abulfit.myshopify.com";
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    const result = request.method === "tools/list" ? { tools: [{ name: "search_catalog" }] } :
      { structuredContent: { catalog: { products: [
        { id: "crop-top", title: "Staple Crop Top", seller: { domain } },
        { id: "bralette", title: "Empower Seamless Bralette", seller: { domain } },
      ] } } };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  const adapter = new ShopMcpAdapter("AYBL", domain, fake);
  assert.deepEqual((await adapter.search("sports bra")).map(p => p.id), ["crop-top", "bralette"]);
});

test("a size-M task searches and inspects the shop for M, not the old hard-coded S", async () => {
  const { Runner } = await import("../src/runner.ts");
  const { ScriptedPlanner } = await import("../src/planner.ts");
  const { ShopMcpRouter, ShopMcpAdapter } = await import("../src/adapters/shopmcp.ts");
  const sent: any[] = [];
  const fake = async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "search_catalog" }, { name: "get_product" }] } });
    sent.push(request.params.arguments);
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { catalog: { products: [] } } } });
  };
  const router = new ShopMcpRouter();
  (router.adapters as any)["abulfit.myshopify.com"] = new ShopMcpAdapter("AYBL", "abulfit.myshopify.com", fake);
  const { mkdtemp } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "concierge-size-m-"));
  const planner = new ScriptedPlanner([{ type: "search", site: "AYBL", domain: "abulfit.myshopify.com", query: "leggings", reason: "r" }, { type: "stop", site: "AYBL", domain: "abulfit.myshopify.com", reason: "done" }] as any);
  await new Runner({ planner, adapter: router, runsRoot: root, mode: "real", taskContext: "leggings, size M please", profile: { required: [], avoided: [], currency: "GBP", perItemMax: 60, cartMax: 150 } } as any).run();
  assert.deepEqual(sent[0].catalog.filters.attributes, [{ name: "Size", values: ["M"] }]);
});
