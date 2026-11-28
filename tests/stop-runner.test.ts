import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StopController } from "../src/stop.ts";
import { Runner } from "../src/runner.ts";
import { ScriptedPlanner } from "../src/planner.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";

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
  const resumeFrom = { step: 5, status: "stopped" as const, cartSnapshot: [], candidates: [], stopped: true, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cartRef: { cartId: "c1", expectedLine: line }, cartTotal: 42 };
  const runner = new Runner({ planner: new ScriptedPlanner(), adapter, runsRoot: root, resumeAfterUnlock: true, resumeFrom });
  const state = await runner.run();
  const actions = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(actions.map((a) => a.action), ["verify_cart", "prepare_checkout"]);
  assert.match(actions[0].adapterSummary, /严格核对一致/);
  assert.equal(state.status, "waiting_for_human");
});

test("a second cart mismatch stops the runner and writes a stop report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-verify-"));
  const planner = new ScriptedPlanner([{ type: "verify_cart", domain: "mock.shop", productId: "p", reason: "post-add" }]);
  const adapter = MockShopAdapter.forTest({ expectedLine: { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" }, cartLines: [{ lineId: "x", productId: "p", variantId: "wrong", quantity: 1, unitPrice: 42, currency: "CAD" }], afterRepairLines: [{ lineId: "y", productId: "p", variantId: "wrong2", quantity: 1, unitPrice: 42, currency: "CAD" }] });
  const runner = new Runner({ planner, adapter, runsRoot: root });
  const state = await runner.run();
  assert.equal(state.status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /核对.*2 次|两次/);
});

test("planner stop action produces a stopped state and report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-planner-stop-"));
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "没有候选" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root });
  assert.equal((await runner.run()).status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /没有候选/);
});
