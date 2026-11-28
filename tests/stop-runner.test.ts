import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StopController } from "../src/stop.ts";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import type { Planner } from "../src/planner.ts";

test("mid-flight stop aborts a hanging fetch and records an uncertain sent mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-stop-"));
  const stop = new StopController(join(root, "STOP"), 10);
  const operation = stop.runTracked("cartLinesAdd", true, async (signal) => {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  await writeFile(join(root, "STOP"), String(Date.now()), "utf8");
  await assert.rejects(operation);
  assert.deepEqual(stop.uncertainActions(), ["cartLinesAdd"]);
  assert.ok((stop.stopLatencyMs() ?? 999) < 200);
  stop.close();
});

test("after an unlock marker, resumed runner forces verify_cart first", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-resume-"));
  await writeFile(join(root, "UNLOCKED"), "human", "utf8");
  // compare is local-only, so this test stays offline
  const planner = new ScriptedPlanner([{ type: "compare", domain: "mock.shop", productIds: ["p"], reason: "preset" }]);
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({ cartLines: [] }), runsRoot: root, resumeAfterUnlock: true });
  await runner.run();
  const audit = await readFile(join(runner.runDir, "audit.jsonl"), "utf8");
  assert.equal(JSON.parse(audit.trim().split(/\r?\n/)[0]!).action, "verify_cart");
});

test("resume reattaches the stopped run's cart, verifies it, then only hands off", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-reattach-"));
  const line = { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" };
  const adapter = MockShopAdapter.forTest({ cartLines: [{ ...line, lineId: "l1" }] });
  const resumeFrom = { step: 5, status: "stopped" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: true, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cartRef: { cartId: "c1", expectedLine: line }, cartTotal: 42 };
  const runner = new Runner({ planner: new ScriptedPlanner(), adapter, runsRoot: root, resumeAfterUnlock: true, resumeFrom });
  const state = await runner.run();
  const actions = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(actions.map((a) => a.action), ["verify_cart", "prepare_checkout"]);
  assert.match(actions[0].adapterSummary, /严格核对一致/);
  assert.equal(state.status, "waiting_for_human");
});

test("resume uses the real cart id from local ACTIVE_CART.json when state.json only has the redacted one", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-active-cart-"));
  const line = { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" };
  await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ cartId: "gid://shopify/Cart/REAL123456", shop: "abulfit.myshopify.com", expectedLine: line }), "utf8");
  const adapter = MockShopAdapter.forTest({ cartLines: [] });
  const resumeFrom = { step: 9, status: "stopped" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: true, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cartRef: { cartId: "gid://…[redacted]", shop: "abulfit.myshopify.com", expectedLine: line } };
  new Runner({ planner: new ScriptedPlanner([]), adapter, runsRoot: root, resumeAfterUnlock: true, resumeFrom });
  assert.equal(adapter.cartRef().cartId, "gid://shopify/Cart/REAL123456");
});

test("a second cart mismatch stops the runner and writes a stop report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-verify-"));
  const planner = new ScriptedPlanner([{ type: "verify_cart", domain: "mock.shop", productId: "p", reason: "post-add" }]);
  const adapter = MockShopAdapter.forTest({ expectedLine: { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" }, cartLines: [{ lineId: "x", productId: "p", variantId: "wrong", quantity: 1, unitPrice: 42, currency: "CAD" }], afterRepairLines: [{ lineId: "y", productId: "p", variantId: "wrong2", quantity: 1, unitPrice: 42, currency: "CAD" }] });
  const runner = new Runner({ planner, adapter, runsRoot: root });
  const state = await runner.run();
  assert.equal(state.status, "stopped");
  // the reason names the real difference, not just "mismatch"
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /核对不一致.*variantId: expected v, got wrong2/);
});

test("planner stop action produces a stopped state and report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-planner-stop-"));
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "没有候选" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root });
  assert.equal((await runner.run()).status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /没有候选/);
});

test("data issues are stored locally, audited, and included in the stop report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-data-issue-"));
  const planner = new ScriptedPlanner([
    { type: "flag_data_issue", site: "mock.shop", domain: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25", reason: "contradictory total" },
    { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "bad source data" },
  ]);
  let shopRequests = 0;
  const resumeFrom = { step: 1, status: "running" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, observedText: ["2 x 10 = 25"] };
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({ onRequest: () => { shopRequests++; } }), runsRoot: root, resumeFrom });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, [{ site: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25" }]);
  assert.equal(shopRequests, 0);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit[0].action, "flag_data_issue");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /我注意到这些数据有问题，没有采信.*total does not match/s);
});

test("model spend above the task limit stops on H6 before executing its action", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-budget-"));
  let executed = false;
  const planner: Planner = {
    async next() { return { type: "search", domain: "mock.shop", query: "shirt", reason: "test" }; },
    takeUsage() { return { promptTokens: 2_000_000, cacheHitTokens: 0, cacheMissTokens: 2_000_000, completionTokens: 0 }; },
  };
  const adapter = MockShopAdapter.forTest({ onRequest: () => { executed = true; } });
  const runner = new Runner({ planner, adapter, runsRoot: root });
  const state = await runner.run();
  assert.equal(state.status, "stopped");
  assert.equal(executed, false);
  assert.ok(state.cumulativeCost.modelTokens >= 2_000_000);
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /H6/);
});

test("mid-flight emergency stop aborts an in-flight planner request and records latency", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-planner-abort-"));
  const planner: Planner = { async next(_history, signal) { await new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })); return null; } };
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root });
  const running = runner.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(join(root, "STOP"), String(Date.now()), "utf8");
  const state = await running;
  assert.equal(state.status, "stopped");
  const report = await readFile(join(runner.runDir, "stop-report.md"), "utf8");
  assert.match(report, /模型请求已取消/);
  assert.match(report, /停止延迟：\d+ ms/);
});
