import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShopMcpRouter } from "../src/adapters/shopmcp.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { attachCart, Runner } from "../src/runner.ts";

const stoppedEmpty = { step: 25, status: "stopped" as const, stopped: true, mode: "real", taskContext: "运动文胸", cartSnapshot: [], candidates: [], dataIssues: [], cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };

// Moonny 11-29: emergency stop on a real-shop task before anything was added left cartRef = {} in state.json;
// Unlock then threw "Cannot restore a cart from an unknown merchant" at her.
test("unlocking a real-shop run stopped with an empty cart ({} cartRef) starts clean instead of throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-reattach-empty-"));
  const make = () => new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "abulfit.myshopify.com", reason: "done" }]), adapter: new ShopMcpRouter(), runsRoot: root, runDir: join(root, "run"), resumeFrom: { ...stoppedEmpty, cartRef: {} }, resumeAfterUnlock: true, mode: "real" } as any);
  assert.doesNotThrow(make);
  const state = (make() as any).state;
  assert.deepEqual(state.cartSnapshot, []);
  assert.equal(state.cartRef, undefined);
});

test("a cart from another mode or shop is dropped quietly, with its budget and lines", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-reattach-foreign-"));
  const runDir = join(root, "run");
  const demoLine = { productId: "tee", variantId: "tee-v", quantity: 1, unitPrice: 40, currency: "CAD" };
  await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ cartId: "demo-cart", shop: "mock.shop", expectedLine: demoLine, runDir }), "utf8");
  const resumeFrom = { ...stoppedEmpty, cartRef: { cartId: "demo-cart", shop: "mock.shop", expectedLine: demoLine }, cartSnapshot: [demoLine], inCart: ["tee-v"], cartTotal: 40 };
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "abulfit.myshopify.com", reason: "done" }]), adapter: new ShopMcpRouter(), runsRoot: root, runDir, resumeFrom, resumeAfterUnlock: true, mode: "real" } as any) as any;
  assert.deepEqual(runner.state.cartSnapshot, []);
  assert.equal(runner.state.cartTotal, 0);
  assert.deepEqual(runner.gateState.inCart, []);
  assert.equal(runner.gateState.cartTotal, 0);
});

test("attachCart only reattaches a cart with an id at a shop the adapter knows", () => {
  const router = new ShopMcpRouter();
  assert.equal(attachCart(router, undefined), false);
  assert.equal(attachCart(router, {}), false);
  assert.equal(attachCart(router, { cartId: "c", shop: "mock.shop" }), false);
  assert.equal(attachCart(router, { cartId: "c", shop: "abulfit.myshopify.com" }), true);
});

// Moonny 11-29 (P0): real-shop "运动内衣", emergency stop while inspecting the 4th item with nothing in the cart, then
// Unlock → "mock.shop is only available in Demo shop mode." The forced post-unlock verify_cart fell back to mock.shop.
test("unlocking a real-shop run with no cart goes on at TALA/AYBL and never touches mock.shop", async () => {
  const { ShopMcpAdapter } = await import("../src/adapters/shopmcp.ts");
  const root = await mkdtemp(join(tmpdir(), "concierge-unlock-real-"));
  const shopsCalled: string[] = [];
  const fake = (shop: string) => async (_url: string, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    if (request.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "search_catalog" }, { name: "get_product" }] } });
    shopsCalled.push(shop);
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { structuredContent: { catalog: { products: [] } } } });
  };
  const router = new ShopMcpRouter();
  (router.adapters as any)["wearetala.myshopify.com"] = new ShopMcpAdapter("TALA", "wearetala.myshopify.com", fake("TALA"));
  (router.adapters as any)["abulfit.myshopify.com"] = new ShopMcpAdapter("AYBL", "abulfit.myshopify.com", fake("AYBL"));
  const seen: any[] = [];
  const planner = new ScriptedPlanner([
    { type: "search", site: "AYBL", domain: "abulfit.myshopify.com", query: "sports bra", reason: "carry on after unlock" },
    { type: "stop", site: "AYBL", domain: "abulfit.myshopify.com", reason: "done" },
  ] as any);
  const runner = new Runner({ planner: { next: async (h: any) => { seen.push(h.at(-1)?.action?.domain); return planner.next(h); } }, adapter: router, runsRoot: root, runDir: join(root, "run"), mode: "real",
    resumeFrom: { ...stoppedEmpty, cartRef: {}, observed: { "abulfit.myshopify.com::p4": { id: "p4", site: "abulfit.myshopify.com", attributes: [], variants: [] } } } as any, resumeAfterUnlock: true, taskContext: "运动内衣" } as any);
  const state = await runner.run();
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit.some((entry) => entry.params?.domain === "mock.shop" || /mock\.shop/.test(String(entry.reason))), false, JSON.stringify(audit.map((e) => [e.action, e.params?.domain, e.reason])));
  assert.equal(audit[0].action, "search");
  assert.deepEqual(shopsCalled, ["AYBL"]);
  assert.equal(state.mode, "real");
  assert.equal(state.taskContext, "运动内衣");
  assert.ok(state.observed?.["abulfit.myshopify.com::p4"], "products already checked before the stop are kept");
});
