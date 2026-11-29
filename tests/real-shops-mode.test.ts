import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gate.ts";
import { loadPolicy, readActiveCart } from "../src/runner.ts";
import { isShopUnreachable, shopUnreachable, shopsUnreachable, stopReason } from "../src/stop-reasons.ts";
import { RulePlanner } from "../src/planner.ts";
import { REAL_SHOPS } from "../src/adapters/shopmcp.ts";
import { readFileSync } from "node:fs";

test("npm demo and demo:real both enter the keyless RulePlanner branch", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts.demo, "tsx src/cli.ts demo");
  assert.equal(manifest.scripts["demo:real"], "tsx src/cli.ts demo-real");
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /command === "demo-real"/);
  assert.match(cli, /real \? new ShopMcpRouter\(\) : new MockShopAdapter\(\)/);
  assert.match(cli, /command === "live-test-ds"\s*\? liveModelPlanner\(\)\s*:\s*new RulePlanner\(\{ shop: adapter, profile, task,/);
});
import { resolveProfile, resolveStartMode } from "../src/start-request.ts";
// @ts-expect-error browser module is intentionally plain JavaScript
import { englishReason, searchedLine, shouldShowAdjust, timelineMessage } from "../public/concierge.js";

const state = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: [], avoided: [], observed: {}, inCart: [] };

test("shop modes expose only their own stores at the Gate", () => {
  const tala = { type: "search", site: "TALA", domain: "wearetala.myshopify.com", query: "socks", reason: "test" } as const;
  const mock = { type: "search", site: "mock.shop", domain: "mock.shop", query: "socks", reason: "test" } as const;
  assert.deepEqual(check(tala, state, loadPolicy(process.cwd(), "mock")), { kind: "stop", hardline: "H5", reason: "TALA is only available in Real shops mode." });
  assert.deepEqual(check(mock, state, loadPolicy(process.cwd(), "real")), { kind: "stop", hardline: "H5", reason: "mock.shop is only available in Demo shop mode." });
});

test("keyless real planner searches the person's task, never Alex's leggings", async () => {
  const action = await new RulePlanner({ shop: REAL_SHOPS, task: "long sports socks",
    profile: { required: [], avoided: [], soft: [], currency: "GBP", perItemMax: 45, cartMax: 100 } }).next([]);
  assert.equal(action?.type, "search");
  assert.equal(action && "query" in action ? action.query : undefined, "long sports socks");
});

test("old or cross-run active cart pointers are ignored", async () => {
  const root = await mkdtemp(join(tmpdir(), "active-cart-"));
  try {
    await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ shop: "mock.shop", cartId: "old" }));
    assert.equal(readActiveCart(root, "run-new", { shop: "mock.shop", cartId: "redacted" }), undefined);
    await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ shop: "mock.shop", cartId: "other", runDir: "run-other" }));
    assert.equal(readActiveCart(root, "run-new"), undefined);
    await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ shop: "mock.shop", cartId: "mine", runDir: "run-new" }));
    assert.equal(readActiveCart(root, "run-new")?.cartId, "mine");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("user Chinese is preserved but ids are still hidden", () => {
  const text = "No result for Moonny's request ‘运动文胸’; try another item.";
  assert.equal(englishReason(text, "fallback"), text);
  assert.equal(timelineMessage({ action: "stop", reason: "productId=gid://shopify/Product/1" }), "I stopped before anything else changed.");
});

test("Adjust appears only after a successful cart handoff", () => {
  assert.equal(shouldShowAdjust({ running: false, state: { status: "waiting_for_human", addedThisRun: true, cartSnapshot: [{}] } }), true);
  assert.equal(shouldShowAdjust({ running: false, state: { status: "stopped", addedThisRun: true, cartSnapshot: [{}] } }), false);
  assert.equal(shouldShowAdjust({ running: false, state: { status: "waiting_for_human", addedThisRun: false, cartSnapshot: [] } }), false);
});

test("every system stop kind is specific", () => {
  const reasons = [
    stopReason("emergency"), stopReason("spend_cap"), stopReason("shop_page", { page: "login" }), stopReason("shop_page", { page: "captcha" }), stopReason("shop_page", { page: "personal_info" }), stopReason("shop_page", { page: "payment" }),
    stopReason("cart_mismatch"), stopReason("model_error"), stopReason("shop_unreachable", { shop: "TALA", error: "429" }),
  ];
  for (const reason of reasons) { assert.ok(reason.length > 25); assert.doesNotMatch(reason, /could not continue safely|Stopped safely/i); }
});

test("one unreachable real shop is skipped, never silently replaced with mock", () => {
  assert.equal(shopUnreachable("TALA", "429", "AYBL"), "TALA isn't reachable right now (429), so this time I only looked at AYBL.");
  assert.equal(shopsUnreachable("429"), "Neither TALA nor AYBL is reachable right now (429). You can try the Demo shop (mock.shop — for demonstration only, nothing there can really be bought).");
  assert.equal(isShopUnreachable("TALA isn't reachable right now (429), so this time I only looked at AYBL."), true);
  assert.equal(isShopUnreachable("No candidates"), false);
});

test("Ask defaults to real shops; only Alex or the demo button enters Demo, and the next Ask is real again", () => {
  assert.deepEqual(resolveStartMode({}), { realMode: true, mode: "real", useDemo: false });
  assert.deepEqual(resolveStartMode({ useDemo: true }), { realMode: false, mode: "mock", useDemo: true });
  assert.deepEqual(resolveStartMode({ mode: "mock" }), { realMode: false, mode: "mock", useDemo: false });
  assert.deepEqual(resolveStartMode({ mode: "mock", useDemo: true }), { realMode: false, mode: "mock", useDemo: true });
  // No toggle, no persistence: a fresh plain Ask is always real again.
  assert.equal(resolveStartMode({}).mode, "real");
});

test("real-mode defaults are loose and GBP; demo mode stays on Alex's CAD profile", () => {
  const real = resolveProfile({}, undefined);
  assert.equal(real.currency, "GBP");
  assert.equal(real.perItemMax, 60);
  assert.equal(real.cartMax, 150);
  assert.deepEqual(real.required, []);
  assert.equal(resolveProfile({ useDemo: true }, undefined).currency, "CAD");
  const coerced = resolveProfile({}, { required: [], avoided: [], currency: "CAD", perItemMax: 50, cartMax: 120, about: [] });
  assert.equal(coerced.currency, "GBP");
  assert.equal(coerced.perItemMax, 50);
});

test("the stop card Searched line is built from this run's audit, not the model", () => {
  assert.equal(searchedLine([
    { action: "search", params: { domain: "wearetala.myshopify.com", query: "long socks" } },
    { action: "search", params: { domain: "wearetala.myshopify.com", query: "socks" } },
    { action: "search", params: { domain: "abulfit.myshopify.com", query: "socks" } },
  ]), "Searched: TALA — 'long socks', 'socks'; AYBL — 'socks'");
  assert.equal(searchedLine([]), "");
});
