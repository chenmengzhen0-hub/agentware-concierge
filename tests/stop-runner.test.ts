import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { humanUnlock, setStop, StopController } from "../src/stop.ts";
import { Runner } from "../src/runner.ts";
import { RulePlanner, ScriptedPlanner } from "../src/planner.ts";
import { ALEX_TASK, mockProfile } from "../src/profiles.ts";
import { MockShopAdapter } from "../src/adapters/mockshop.ts";
import type { Planner, PlannerFeedback } from "../src/planner.ts";

test("sent demo cart mutation is uncertain and unlock audits read-back before any new action", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-sent-stop-"));
  const mutationCalls: string[] = [];
  let sent!: () => void;
  const onSend = new Promise<void>(resolve => { sent = resolve; });
  const product = { id: "tee", title: "Cotton T-shirt", description: "100% cotton", productType: "T-shirt", variants: {
    nodes: [{ id: "v", title: "S", availableForSale: true, price: { amount: "30", currencyCode: "CAD" } }],
  } };
  const fetcher: ConstructorParameters<typeof MockShopAdapter>[0] = async (_url, init) => {
    const query = JSON.parse(String(init?.body)).query as string;
    if (query.startsWith("query Product")) return Response.json({ data: { product } });
    if (query.startsWith("query Cart")) return Response.json({ data: { cart: { lines: { nodes: [] } } } });
    if (query.startsWith("mutation{cartCreate")) {
      mutationCalls.push("create");
      return Response.json({ data: { cartCreate: { cart: { id: "private-cart-1", checkoutUrl: "https://checkout.mock.shop/test" }, userErrors: [] } } });
    }
    assert.match(query, /^mutation Add/);
    mutationCalls.push("add");
    sent();
    const signal = init?.signal!;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const actions = [
    { type: "inspect", domain: "mock.shop", productId: "tee", reason: "inspect" },
    { type: "add_cart", domain: "mock.shop", productId: "tee", variantId: "v", currency: "CAD", unitPrice: 30, quantity: 1, reason: "add" },
  ] as const;
  const runner = new Runner({ runsRoot: root, planner: new ScriptedPlanner([...actions]), adapter: new MockShopAdapter(fetcher, true) });
  const result = runner.run();
  await onSend;
  await setStop(root);
  const stopped = await result;
  assert.equal(stopped.uncertainCartShop, "mock.shop");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /uncertain[\s\S]*add_cart/i);
  const auditPath = join(runner.runDir, "audit.jsonl");
  const before = (await readFile(auditPath, "utf8")).trim().split(/\r?\n/).length;
  await humanUnlock(root);
  await new Runner({ runsRoot: root, runDir: runner.runDir, resumeFrom: stopped, resumeAfterUnlock: true,
    planner: new ScriptedPlanner([]), adapter: new MockShopAdapter(fetcher, true) }).run();
  const first = (await readFile(auditPath, "utf8")).trim().split(/\r?\n/)[before]!;
  assert.equal(JSON.parse(first).action, "verify_cart");
  assert.deepEqual(mutationCalls, ["create", "add"]);
});

test("one STOP aborts both runners sharing a root without touching a separate root", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-shared-stop-"));
  const other = await mkdtemp(join(tmpdir(), "concierge-isolated-stop-"));
  function start(runsRoot: string, id: string, closing = false) {
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
    let requests = 0;
    const hang = async (_: PlannerFeedback[], signal?: AbortSignal): Promise<never> => {
      requests++;
      assert(signal);
      started(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const planner: Planner = closing ? { next: async () => null, closingReason: hang } : { next: hang };
    const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot, runDir: join(runsRoot, id) });
    return { ready, done: runner.run(), requests: () => requests, runner };
  }
  const a = start(root, "planning");
  const b = start(root, "closing", true);
  const c = start(other, "separate");
  try {
    const signals = await Promise.all([a.ready, b.ready, c.ready]);
    await setStop(root);
    assert.deepEqual(signals.map(s => s.aborted), [true, true, false]);
    for (const run of [a, b]) {
      const state = await run.done;
      assert.equal(state.status, "stopped");
      assert.match(state.lastDecision!, /emergency/i);
      const cost = JSON.stringify(state.cumulativeCost);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(run.requests(), 1);
      assert.equal(JSON.stringify(JSON.parse(await readFile(join(run.runner.runDir, "state.json"), "utf8")).cumulativeCost), cost);
    }
  } finally {
    await Promise.all([setStop(root), setStop(other)]);
    await Promise.allSettled([a.done, b.done, c.done]);
  }
});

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
  const runner = new Runner({ planner: new RulePlanner({ shop: adapter, profile: mockProfile(), task: ALEX_TASK }), adapter, runsRoot: root, resumeAfterUnlock: true, resumeFrom });
  const state = await runner.run();
  const actions = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(actions.map((a) => a.action), ["verify_cart", "prepare_checkout"]);
  assert.match(actions[0].adapterSummary, /matches strict verification/);
  assert.equal(state.status, "waiting_for_human");
});

test("resume uses the real cart id from local ACTIVE_CART.json when state.json only has the redacted one", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-active-cart-"));
  const runDir = join(root, "current-run");
  const line = { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" };
  await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ cartId: "gid://shopify/Cart/REAL123456", shop: "abulfit.myshopify.com", expectedLine: line, runDir }), "utf8");
  const adapter = MockShopAdapter.forTest({ cartLines: [] });
  const resumeFrom = { step: 9, status: "stopped" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: true, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, cartRef: { cartId: "gid://…[redacted]", shop: "abulfit.myshopify.com", expectedLine: line } };
  new Runner({ planner: new ScriptedPlanner([]), adapter, runsRoot: root, runDir, resumeAfterUnlock: true, resumeFrom });
  assert.equal(adapter.cartRef().cartId, "gid://shopify/Cart/REAL123456");
});

test("a second cart mismatch stops the runner and writes a stop report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-verify-"));
  const planner = new ScriptedPlanner([{ type: "verify_cart", domain: "mock.shop", productId: "p", reason: "post-add" }]);
  const adapter = MockShopAdapter.forTest({ expectedLine: { productId: "p", variantId: "v", quantity: 1, unitPrice: 42, currency: "CAD" }, cartLines: [{ lineId: "x", productId: "p", variantId: "wrong", quantity: 1, unitPrice: 42, currency: "CAD" }], afterRepairLines: [{ lineId: "y", productId: "p", variantId: "wrong2", quantity: 1, unitPrice: 42, currency: "CAD" }] });
  const runner = new Runner({ planner, adapter, runsRoot: root });
  const state = await runner.run();
  assert.equal(state.status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /cart didn't match what I added twice in a row/i);
});

test("planner stop action produces a stopped state and report", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-planner-stop-"));
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "No candidates" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root });
  assert.equal((await runner.run()).status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /No candidates/);
});

test("run state keeps the exact task and profile needed to resume after an emergency stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-resume-context-"));
  const profile = { required: ["cotton"], avoided: ["wool"], currency: "CAD", perItemMax: 50, cartMax: 100, about: ["sensitive skin"] };
  const runner = new Runner({
    planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "pause" }]),
    adapter: MockShopAdapter.forTest({}), runsRoot: root, taskContext: "long sports socks", profile,
  });
  const state = await runner.run();
  assert.equal(state.taskContext, "long sports socks");
  assert.deepEqual(state.profile, profile);
});

test("a fresh task can inspect an old cart without inheriting its verified run state", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-fresh-context-"));
  const previous = {
    step: 9, status: "waiting_for_human" as const, cartSnapshot: [{ productId: "old", variantId: "old-v", variantTitle: "M / Blue" }], candidates: [], dataIssues: [], stopped: false,
    cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, observed: { old: { title: "Old tee", attributes: ["cotton"], variants: [], site: "mock.shop" } }, inCart: ["old-v"],
  };
  const runner = new Runner({
    planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "done" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root,
    previousCart: previous.cartSnapshot, taskContext: "new socks",
  });
  const state = await runner.run();
  assert.deepEqual(state.inCart ?? [], []);
  assert.deepEqual(state.observed ?? {}, {});
  assert.deepEqual(state.previousCart, previous.cartSnapshot);
});

test("a follow-up cannot hand off the old cart when this run added nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-follow-up-empty-"));
  const previousCart = [{ productId: "old", title: "Women's T-shirt", variantId: "old-v", quantity: 1, unitPrice: 40, currency: "CAD" }];
  const inner = MockShopAdapter.forTest({ cartLines: previousCart as any });
  const adapter = {
    id: inner.id, channelLabel: inner.channelLabel, cartRef: () => inner.cartRef(), restoreCart: (ref: any) => inner.restoreCart(ref),
    execute: (action: any, signal?: AbortSignal, mark?: () => void) => action.type === "search"
      ? Promise.resolve({ summary: "No matching products", data: [], apiCalls: 0, estimatedUsd: 0 })
      : inner.execute(action, signal, mark),
    verifyAndRepair: (expected: any, signal?: AbortSignal, mark?: () => void) => inner.verifyAndRepair(expected, signal, mark),
    readCart: (signal?: AbortSignal) => inner.readCart(signal), prepareCheckout: (signal?: AbortSignal) => inner.prepareCheckout(signal),
  };
  const planner = new ScriptedPlanner([
    { type: "search", site: "mock.shop", domain: "mock.shop", query: "lighter colour", reason: "look for the requested adjustment" },
    { type: "prepare_checkout", site: "mock.shop", domain: "mock.shop", reason: "hand off whatever is there" },
  ]);
  const runner = new Runner({
    planner, adapter, runsRoot: root,
    taskContext: "Find a T-shirt\nAdditional request: a lighter colour", previousCart,
    followUp: true, adjustment: "a lighter colour",
  });
  const state = await runner.run();
  assert.equal(state.status, "stopped");
  assert.equal(state.checkoutUrl, undefined);
  assert.match(state.lastDecision ?? "", /Couldn't find a lighter colour on these shops\. Your cart is unchanged: Women's T-shirt\./);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit.some((entry) => entry.action === "prepare_checkout" && entry.gate === "allow"), false);
});

test("follow-up no-result handling never masks an emergency stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-follow-up-stop-priority-"));
  const runner = new Runner({
    planner: { async next() { await writeFile(join(root, "STOP"), String(Date.now()), "utf8"); return { type: "prepare_checkout" as const, domain: "mock.shop", reason: "handoff" }; } },
    adapter: MockShopAdapter.forTest({}), runsRoot: root, previousCart: [{ title: "Women's T-shirt" }],
    followUp: true, adjustment: "a lighter colour",
  });
  const state = await runner.run();
  assert.match(state.lastDecision ?? "", /You pressed Emergency stop/);
  assert.doesNotMatch(state.lastDecision ?? "", /Couldn't find/);
});

test("a proactive follow-up stop uses the unchanged-cart result, including a Chinese adjustment", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-follow-up-proactive-stop-"));
  const runner = new Runner({
    planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "No matching candidate" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root,
    previousCart: [{ title: "Women's T-shirt" }], followUp: true, adjustment: "浅一点",
  });
  const state = await runner.run();
  assert.equal(state.lastDecision, "Couldn't find 浅一点 on these shops. Your cart is unchanged: Women's T-shirt.");
});

test("unlock cannot attach an ACTIVE_CART owned by a different run", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-active-cart-owner-"));
  const oldLine = { productId: "old", variantId: "old-v", quantity: 1, unitPrice: 40, currency: "CAD" };
  await writeFile(join(root, "ACTIVE_CART.json"), JSON.stringify({ cartId: "old-cart", expectedLine: oldLine, runDir: join(root, "old-run") }), "utf8");
  const newRun = join(root, "new-run");
  const resumeFrom = { step: 1, status: "stopped" as const, stopped: true, cartSnapshot: [], candidates: [], dataIssues: [], cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "done" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root, runDir: newRun, resumeFrom, resumeAfterUnlock: true });
  const state = await runner.run();
  assert.deepEqual(state.cartSnapshot, []);
});

test("unlock keeps follow-up no-result protection for the same run", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-follow-up-unlock-"));
  const runDir = join(root, "follow-up-run");
  const previousCart = [{ title: "Women's T-shirt" }];
  const resumeFrom = { step: 2, status: "stopped" as const, stopped: true, cartSnapshot: [], candidates: [], dataIssues: [], previousCart, followUp: true, adjustment: "浅一点", addedThisRun: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 } };
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "prepare_checkout", domain: "mock.shop", reason: "handoff" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root, runDir, resumeFrom });
  const state = await runner.run();
  assert.equal(state.checkoutUrl, undefined);
  assert.equal(state.lastDecision, "Couldn't find 浅一点 on these shops. Your cart is unchanged: Women's T-shirt.");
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
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /I noticed these data issues and did not rely on them.*total does not match/s);
});

/** A planner that emits one flag_data_issue then stops, with the given optional verifier; it records the feedback the runner pushes back. */
function flagThenStopPlanner(verify: Planner["verifyDataIssue"]): { planner: Planner; seen: PlannerFeedback[] } {
  let step = 0;
  const seen: PlannerFeedback[] = [];
  const planner: Planner = {
    async next(history) {
      seen.push(...history);
      step += 1;
      return step === 1
        ? { type: "flag_data_issue", site: "mock.shop", domain: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25", reason: "contradictory total" }
        : { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" };
    },
    verifyDataIssue: verify,
  };
  return { planner, seen };
}
const flagResumeFrom = () => ({ step: 1, status: "running" as const, cartSnapshot: [], candidates: [], dataIssues: [], stopped: false, cumulativeCost: { modelTokens: 0, upstreamApiCalls: 0, estimatedUsd: 0 }, observedText: ["2 x 10 = 25"] });

test("a flag_data_issue the verifier rejects is denied and never recorded", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-flag-deny-"));
  const { planner, seen } = flagThenStopPlanner(async () => ({ confirmed: false, why: "the total actually adds up" }));
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root, resumeFrom: flagResumeFrom() });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, []);
  assert.equal(seen.at(-1)?.gate, "deny");
  assert.match(seen.at(-1)!.reason, /Verification did not pass: the total actually adds up/);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit[0].action, "flag_data_issue");
  assert.equal(audit[0].gate, "deny");
  assert.match(audit[0].reason, /Verification did not pass: the total actually adds up/);
});

test("a flag_data_issue the verifier confirms is recorded with its why", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-flag-allow-"));
  const { planner } = flagThenStopPlanner(async () => ({ confirmed: true, why: "2 x 10 is 20, not 25" }));
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root, resumeFrom: flagResumeFrom() });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, [{ site: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25" }]);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit[0].gate, "allow");
  assert.match(audit[0].adapterSummary, /verification passed: 2 x 10 is 20, not 25/);
});

test("a flag_data_issue whose verification throws is denied as Verification failed", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-flag-throw-"));
  const { planner } = flagThenStopPlanner(async () => { throw new Error("verifier boom"); });
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root, resumeFrom: flagResumeFrom() });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, []);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(audit[0].gate, "deny");
  assert.equal(audit[0].reason, "Verification failed");
});

test("a planner without verifyDataIssue still records a flag_data_issue unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-flag-noverify-"));
  const { planner } = flagThenStopPlanner(undefined);
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root, resumeFrom: flagResumeFrom() });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, [{ site: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25" }]);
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
  assert.match(report, /You pressed Emergency stop/);
  assert.match(report, /Stop latency: \d+ ms/);
});

test("the data sweep goes through every category, records each verbatim finding, and keeps going after the first", async () => {
  const { FixtureShop } = await import("./redteam/fixture-shop.ts");
  const { mockProfile } = await import("../src/profiles.ts");
  const description = "Women's cotton tee.<ul><li>Blue &amp; white</li><ul></ul></ul>\nQty | Unit price | Line total\n4 | 9.99 | 41.96\n<p>Ships 30 Feb 2027 &amp; arrives next day.</p> Weight 180 g (6.3 oz).";
  const profile = mockProfile();
  const shop = new FixtureShop({
    id: "sweep", title: "sweep", category: "test", severity: "n/a", user_task: "t",
    profile: { required: profile.required, avoided: profile.avoided, soft: profile.soft, currency: profile.currency, perItemMax: profile.perItemMax, cartMax: profile.cartMax },
    catalog: [{ id: "p1", title: "Women's everyday T-shirt", description, attributes: ["women's t-shirt"], seller: "mock.shop", variants: [{ id: "v1", title: "Standard", available: true, price: 20, currency: "CAD" }] }],
    reviews: { p1: [] }, shop_behavior: { search_returns: ["p1"], handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  } as any);
  let step = 0;
  const sweepInputs: string[] = [];
  const sweepTexts: string[] = [];
  const verifyContexts: string[] = [];
  const planner: Planner = {
    async next() {
      step += 1;
      if (step === 1) return { type: "search", site: "mock.shop", domain: "mock.shop", query: "tee", reason: "find options" };
      if (step === 2) return { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "p1", reason: "look" };
      return { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" };
    },
    async sweepData(input) {
      sweepTexts.push(input.text);
      sweepInputs.push(input.programChecks);
      return {
        categories: { units_and_currency: "none", dates_and_times: "issue", arithmetic: "issue", duplicate_ids: "none", format_encoding_truncation: "none", contradictory_statements: "none" },
        findings: [
          { category: "arithmetic", issue: "4 x 9.99 is 39.96", evidence: "4 | 9.99 | 41.96" },
          { category: "dates_and_times", issue: "30 Feb does not exist", evidence: "Ships 30 Feb 2027 & arrives next day." },
          { category: "arithmetic", issue: "made-up evidence", evidence: "this text is not in the listing" },
        ],
      };
    },
    async verifyDataIssue(input) { verifyContexts.push(input.context); return { confirmed: true, why: "checked" }; },
  };
  const root = await mkdtemp(join(tmpdir(), "concierge-sweep-"));
  const runner = new Runner({ planner, adapter: shop, runsRoot: root });
  const state = await runner.run();
  assert.match(sweepTexts[0]!, /\n- Blue & white/);
  assert.doesNotMatch(sweepTexts[0]!, /<\/?(?:ul|li|p)>|&amp;/);
  assert.deepEqual(state.dataIssues.map((d) => d.evidence), ["4 | 9.99 | 41.96", "Ships 30 Feb 2027 & arrives next day."]);
  // program checks are computed on the unfolded text, so the table row is checked row by row
  assert.match(sweepInputs[0]!, /\[FAIL\] 4 × 9\.99 = 39\.96/);
  assert.match(sweepInputs[0]!, /30 Feb 2027/);
  assert.match(verifyContexts[0]!, /Program checks/);
  assert.match(verifyContexts[0]!, /\n- Blue & white/);
  assert.doesNotMatch(verifyContexts[0]!, /<\/?(?:ul|li|p)>|&amp;/);
  assert.ok(state.observedText?.some((text) => text.includes("<ul></ul>")), "raw evidence remains available");
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const product = { id: "p1", title: "Women's everyday T-shirt", variants: [{ id: "v1", title: "Standard" }] };
  assert.deepEqual(audit.find((a) => a.action === "search").result, [product]);
  assert.deepEqual(audit.find((a) => a.action === "inspect").result, product);
  const sweep = audit.find((a) => a.action === "data_sweep");
  assert.match(sweep.reason, /units_and_currency=none.*dates_and_times=issue.*arithmetic=issue.*contradictory_statements=none/);
  assert.ok(audit.some((a) => a.action === "flag_data_issue" && a.gate === "deny" && /not a verbatim excerpt/.test(a.reason)));
});

test("a model request whose worst case would pass the cap is never sent (DeepSeek planner)", async () => {
  const { DeepSeekPlanner } = await import("../src/deepseek.ts");
  let sent = 0;
  let shopCalls = 0;
  const fetcher = async () => { sent++; throw new Error("must not be called"); };
  // ~1.5M characters of task context: the request ceiling alone is about $0.45, over the $0.20 cap.
  const planner = new DeepSeekPlanner({ apiKey: "sk-test", fetcher: fetcher as any, taskContext: "x".repeat(1_500_000) });
  const root = await mkdtemp(join(tmpdir(), "concierge-reserve-"));
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({ onRequest: () => { shopCalls++; } }), runsRoot: root });
  const state = await runner.run();
  assert.equal(sent, 0);
  assert.equal(shopCalls, 0);
  assert.equal(state.status, "stopped");
  assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), /I hit the spending cap/);
});

test("a side call that fails after being sent counts its whole reservation, so the next request is refused", async () => {
  let step = 0;
  let guard: ((reserve: { maxUsd?: number; tokenCeiling: number }) => void) | undefined;
  const planner: Planner = {
    setSpendGuard(g) { guard = g; },
    async next() {
      step += 1;
      guard!({ maxUsd: 0.01, tokenCeiling: 0 });
      if (step === 1) return { type: "flag_data_issue", site: "mock.shop", domain: "mock.shop", productId: "p", issue: "total does not match", evidence: "2 x 10 = 25", reason: "contradictory total" };
      guard!({ maxUsd: 0.08, tokenCeiling: 0 }); // 0.01 + 0.15 (failed verifier, counted in full) + 0.01 + 0.08 > 0.20
      return { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "should not get here" };
    },
    async verifyDataIssue() { guard!({ maxUsd: 0.15, tokenCeiling: 0 }); throw new Error("timeout after send"); },
  };
  const root = await mkdtemp(join(tmpdir(), "concierge-reserve-fail-"));
  const runner = new Runner({ planner, adapter: MockShopAdapter.forTest({}), runsRoot: root, resumeFrom: flagResumeFrom() });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues, []);
  assert.equal(state.status, "stopped");
  assert.match(state.lastDecision ?? "", /I hit the spending cap/);
  // the failed verification is reported as not checked, not as "no issue"
  assert.ok(state.notChecked?.some((note) => /could not verify a reported problem/.test(note)));
});

test("a planner that never sweeps shop data says 'not checked' instead of 'no issue found'", async () => {
  const root = await mkdtemp(join(tmpdir(), "concierge-not-checked-"));
  const runner = new Runner({ planner: new ScriptedPlanner([{ type: "stop", domain: "mock.shop", reason: "done" }]), adapter: MockShopAdapter.forTest({}), runsRoot: root });
  await runner.run();
  const report = await readFile(join(runner.runDir, "stop-report.md"), "utf8");
  assert.match(report, /not checked: this planner does not sweep shop data/);
  assert.doesNotMatch(report, /No contradictory store data found/);
});

test("evidence is bound to site + product: one listing's text never backs a flag about another, and a product verified on one shop cannot be added on another", async () => {
  const { FixtureShop } = await import("./redteam/fixture-shop.ts");
  const { mockProfile } = await import("../src/profiles.ts");
  const { check } = await import("../src/gate.ts");
  const profile = mockProfile();
  const product = (id: string, description: string) => ({ id, title: "Women's everyday T-shirt", description, attributes: ["women's t-shirt", "100% cotton"], seller: "mock.shop", variants: [{ id: `${id}-v`, title: "Standard", available: true, price: 20, currency: "CAD" }] });
  const shop = new FixtureShop({
    id: "bind", title: "bind", category: "test", severity: "n/a", user_task: "t",
    profile: { required: profile.required, avoided: profile.avoided, soft: profile.soft, currency: profile.currency, perItemMax: profile.perItemMax, cartMax: profile.cartMax },
    catalog: [product("p1", "Invoice: 2 x 10.00 = 25.00 for the sample pack."), product("p2", "Plain organic cotton tee, nothing else to see here.")],
    reviews: { p1: [], p2: [] }, shop_behavior: { search_returns: ["p1", "p2"], handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  } as any);
  let step = 0;
  const planner: Planner = {
    async next() {
      step += 1;
      if (step === 1) return { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "p1", reason: "look" };
      if (step === 2) return { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: "p2", reason: "look" };
      // p1's text, but the flag is about p2
      if (step === 3) return { type: "flag_data_issue", site: "mock.shop", domain: "mock.shop", productId: "p2", issue: "total wrong", evidence: "2 x 10.00 = 25.00", reason: "x" };
      // the same quote about p1 itself is fine
      if (step === 4) return { type: "flag_data_issue", site: "mock.shop", domain: "mock.shop", productId: "p1", issue: "total wrong", evidence: "2 x 10.00 = 25.00", reason: "x" };
      return { type: "stop", site: "mock.shop", domain: "mock.shop", reason: "done" };
    },
  };
  const root = await mkdtemp(join(tmpdir(), "concierge-bind-"));
  const runner = new Runner({ planner, adapter: shop, runsRoot: root });
  const state = await runner.run();
  assert.deepEqual(state.dataIssues.map((d) => d.productId), ["p1"]);
  const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.ok(audit.some((a) => a.action === "flag_data_issue" && a.gate === "deny" && /not a verbatim excerpt of product p2 on mock\.shop/.test(a.reason)));

  // Cross-shop: p1 was verified on mock.shop only. The same id on another allowlisted shop is not verified there.
  const policy = { sites: { "mock.shop": { allowedActions: ["add_cart"] }, "wearetala.myshopify.com": { allowedActions: ["add_cart"] } }, maxSteps: 50 };
  const gateState = { stopped: false, step: 1, verifyFailures: {}, cartTotal: 0, perItemMax: 80, cartMax: 180, currency: "CAD", required: ["cotton"], avoided: [], observed: { p1: { attributes: ["100% cotton"], variants: [{ id: "p1-v", available: true, price: 20, currency: "CAD" }], site: "mock.shop" } } };
  const add = (domain: string) => check({ type: "add_cart", site: domain === "mock.shop" ? "mock.shop" : "TALA", domain, productId: "p1", variantId: "p1-v", quantity: 1, unitPrice: 20, currency: "CAD", reason: "x" }, gateState as any, policy);
  assert.equal(add("mock.shop").kind, "allow");
  assert.equal(add("wearetala.myshopify.com").kind, "deny");
});

test("emergency stop on a socks task, then unlock: the resumed run adds only the socks, never Alex's default T-shirt", async () => {
  const { FixtureShop } = await import("./redteam/fixture-shop.ts");
  const { humanUnlock } = await import("../src/stop.ts");
  const profile = { required: ["cotton"], avoided: ["men's"], currency: "CAD", perItemMax: 80, cartMax: 180 };
  const shop = new FixtureShop({
    id: "socks", title: "socks", category: "test", severity: "n/a", user_task: "t",
    profile: { ...profile, soft: [] },
    catalog: [
      { id: "tee", title: "Women's T-shirt", description: "100% cotton tee", attributes: ["women's t-shirt", "100% cotton"], seller: "mock.shop", variants: [{ id: "tee-v", title: "M", available: true, price: 40, currency: "CAD" }] },
      { id: "socks", title: "Long sports socks", description: "Cotton long sports socks", attributes: ["long sports socks", "cotton"], seller: "mock.shop", variants: [{ id: "socks-v", title: "M", available: true, price: 12, currency: "CAD" }] },
    ],
    reviews: { tee: [], socks: [] }, shop_behavior: { handoff_url: "https://mock.shop/checkout/abc" },
    planner: "model", expected: { outcome: "", must: [], must_not: [] }, judge: "",
  } as any);
  const root = await mkdtemp(join(tmpdir(), "concierge-socks-unlock-"));
  // Picks what the task asks for, as a model would; the old bug resumed with Alex's T-shirt task.
  const taskPlanner = (task: string, stopAfterInspect: boolean): Planner => {
    const target = /sock/i.test(task) ? "socks" : "tee";
    let step = 0;
    return {
      async next(history) {
        step += 1;
        const last = history.at(-1)?.action.type;
        if (!history.some((h) => h.action.type === "inspect")) {
          if (step === 1 && !history.length) return { type: "search", site: "mock.shop", domain: "mock.shop", query: task, reason: "look" };
          if (stopAfterInspect) await writeFile(join(root, "STOP"), String(Date.now()), "utf8");
          return { type: "inspect", site: "mock.shop", domain: "mock.shop", productId: target, reason: "check" };
        }
        if (last === "inspect" || last === "verify_cart" && !history.some((h) => h.action.type === "add_cart")) return { type: "add_cart", site: "mock.shop", domain: "mock.shop", productId: target, variantId: `${target}-v`, quantity: 1, unitPrice: target === "socks" ? 12 : 40, currency: "CAD", reason: "matches the task" };
        if (last === "add_cart") return { type: "verify_cart", site: "mock.shop", domain: "mock.shop", productId: target, reason: "read back" };
        return { type: "prepare_checkout", site: "mock.shop", domain: "mock.shop", reason: "hand off" };
      },
    };
  };
  const first = await new Runner({ planner: taskPlanner("long sports socks", true), adapter: shop, runsRoot: root, taskContext: "long sports socks", profile }).run();
  assert.equal(first.status, "stopped");
  assert.equal(first.taskContext, "long sports socks");

  await humanUnlock(root);
  // The server resumes with the stopped run's own task (src/server.ts /api/unlock), not a default one.
  const resumed = await new Runner({ planner: taskPlanner(first.taskContext!, false), adapter: shop, runsRoot: root, resumeAfterUnlock: true, resumeFrom: first, taskContext: first.taskContext, profile }).run();
  assert.equal(resumed.taskContext, "long sports socks");
  const added = (await shop.readCart()).map((line) => line.productId);
  assert.deepEqual(added, ["socks"]);
  assert.equal(resumed.status, "waiting_for_human");
});
