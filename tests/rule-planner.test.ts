import test from "node:test";
import assert from "node:assert/strict";
import { RulePlanner } from "../src/planner.ts";
import type { Planner, PlannerFeedback } from "../src/planner.ts";
import type { Action } from "../src/actions.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../src/runner.ts";
import { FixtureShop } from "./redteam/fixture-shop.ts";
import { DEMO_CATALOG, MockShopAdapter } from "../src/adapters/mockshop.ts";
import { DEMO_TASK_PROFILE } from "../src/profiles.ts";
import { ModelPlanner } from "../src/model-planner.ts";
import { humanUnlock, setStop } from "../src/stop.ts";

for (const [task, reason] of [
  ["护腕", /doesn't sell wristbands/],
  ["wristband", /doesn't sell wristbands/],
  ["瑜伽垫", /doesn't sell yoga mats/],
  ["yoga mat", /doesn't sell yoga mats/],
  ["便宜点的", /tell me what you want to buy/i],
  ["浅色的", /tell me what you want to buy/i],
] as const) {
  test(`keyless Demo stops without shopping: ${task}`, async () => {
    const runsRoot = await mkdtemp(join(tmpdir(), "concierge-keyless-"));
    const adapter = MockShopAdapter.forTest({});
    const profile = DEMO_TASK_PROFILE;
    const planner = () => new RulePlanner({ shop: adapter, task, profile });
    const runner = new Runner({ planner: planner(), adapter, profile, taskContext: task, runsRoot, mode: "mock" });
    const state = await runner.run();
    assert.equal(state.status, "stopped");
    assert.deepEqual(state.cartSnapshot, []);
    const report = await readFile(join(runner.runDir, "stop-report.md"), "utf8");
    assert.match(report, reason);
    assert.ok(report.includes(`It has: ${Object.keys(DEMO_CATALOG).join(", ")}.`));
    assert.deepEqual((await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line).action), ["stop"]);
    if (task !== "护腕") return;
    await setStop(runsRoot);
    await humanUnlock(runsRoot);
    const resumed = new Runner({ planner: planner(), adapter, profile, taskContext: task, runsRoot, runDir: runner.runDir,
      mode: "mock", resumeAfterUnlock: true, resumeFrom: state });
    const after = await resumed.run();
    assert.equal(after.status, "stopped");
    assert.deepEqual(after.cartSnapshot, []);
    assert.match(await readFile(join(runner.runDir, "stop-report.md"), "utf8"), reason);
    const audit = (await readFile(join(runner.runDir, "audit.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line).action);
    assert.ok(audit.every(action => action === "stop" || action === "verify_cart"), JSON.stringify(audit));
  });
}

test("Demo model fallback cannot invent a task or reuse a tee from the previous round", async () => {
  for (const [taskContext, adjustment, reason] of [
    [undefined, undefined, /tell me what you want to buy/i],
    ["wristband", undefined, /doesn't sell wristbands/],
    ["cotton T-shirt\nAdditional request: a yoga mat", "a yoga mat", /doesn't sell yoga mats/],
  ] as const) {
    const planner = new ModelPlanner({
      protocol: "openai", baseUrl: "https://fixture.invalid", model: "offline", apiKey: "fixture",
      fetcher: async () => new Response("{}"), taskContext, adjustment,
    });
    const action = await planner.next([]);
    assert.equal(action?.type, "stop");
    assert.match(action.reason, reason);
  }
});

for (const [task, required, expected] of [
  ["普通连帽衫，不需要显身材", "Show my shape", "plain"],
  ["a plain hoodie, no need to show my shape", "显身材", "plain"],
  ["普通连帽衫", "显身材", "fitted"],
  ["普通连帽衫", "舒适", "plain"],
  ["墨镜 size S", "低调", "plain"],
] as const) {
  test(`Demo checkout: ${task} / ${required}`, async () => {
    const accessory = task.startsWith("墨镜");
    const profile = { required: [required], avoided: [], currency: "CAD", perItemMax: 50, cartMax: 60 };
    const adapter = new FixtureShop({
      id: "taste", title: "Taste fixture", category: "hoodies", severity: "", user_task: task,
      profile, planner: "scripted", expected: { outcome: "", must: [], must_not: [] }, judge: "",
      catalog: [
        { id: "plain", title: accessory ? "Plain Sunglasses" : "Plain Hoodie", description: "", seller: "mock.shop",
          variants: [{ id: "plain-v", title: accessory ? "Size: M" : "S", price: 20, available: true, currency: "CAD" }] },
        { id: "fitted", title: "Fitted Hoodie", description: "Contour fit", seller: "mock.shop",
          variants: [{ id: "fitted-s", title: "S", price: accessory ? 10 : 25, available: true, currency: "CAD" }] },
      ],
    });
    const planner = new RulePlanner({ shop: { shops: [{ domain: "mock.shop" }] }, profile, task });
    const state = await new Runner({ planner, adapter, profile, taskContext: task,
      runsRoot: await mkdtemp(join(tmpdir(), "concierge-taste-")) }).run();
    assert.equal((state.cartSnapshot[0] as { productId?: string } | undefined)?.productId, expected, state.lastDecision);
  });
}

test("an empty hats search across both real shops stops without size or cross-selling", async () => {
  const shops = [{ domain: "wearetala.myshopify.com", label: "TALA" }, { domain: "abulfit.myshopify.com", label: "AYBL" }];
  const shop = { shops, async execute() { return { data: [], summary: "empty", apiCalls: 0, estimatedUsd: 0 }; } };
  const planner = new RulePlanner({ shop, task: "帽子", profile: {
    size: "S", required: [], avoided: [], currency: "GBP", perItemMax: 100, cartMax: 100,
  } });
  const history: PlannerFeedback[] = [];
  for (const { domain } of shops) {
    const action = await planner.next(history);
    assert.equal(action?.type, "search");
    assert.equal(action.domain, domain);
    history.push({ action, gate: "allow", reason: "", result: await shop.execute() });
  }
  assert.match((await planner.next(history))?.reason ?? "", /^Neither TALA nor AYBL sells hats\.(?: You can try the Demo shop\.)?$/);
});

test("identical offline store data yields identical rule decisions across domains", async () => {
  assert.equal(typeof RulePlanner, "function", "the shared rule planner is available");
  const profile = { required: ["cotton"], avoided: [], currency: "CAD", perItemMax: 50, cartMax: 60 };
  const products = [
    { id: "wrong-size", title: "Cotton T-shirt", description: "", attributes: ["cotton"], variants: [
      { id: "small", title: "S", available: true, currency: "CAD", price: 10 },
    ] },
    { id: "fits", title: "Cotton T-shirt", description: "", attributes: ["cotton"], variants: [
      { id: "medium", title: "M", available: true, currency: "CAD", price: 30 },
    ] },
  ];
  async function run(domain: string) {
    const adapter = {
      shops: [{ domain }],
      async execute(action: Action) {
        assert.equal(action.domain, domain);
        return { summary: "offline fixture", apiCalls: 0, estimatedUsd: 0,
          data: action.type === "search" ? products : action.type === "inspect" ? products.find(p => p.id === action.productId) : undefined };
      },
    };
    const planner: Planner = new RulePlanner({ shop: adapter, profile, task: "cotton T-shirt size M" });
    const history: PlannerFeedback[] = [];
    for (let i = 0; i < 16; i++) {
      const action = await planner.next(history);
      if (!action) break;
      history.push({ action, gate: "allow", reason: "", result: await adapter.execute(action) });
    }
    return history.map(({ action: { domain: _, ...action } }) => action);
  }
  const mock = await run("mock.shop");
  const real = await run("wearetala.myshopify.com");
  assert.deepEqual(mock, real);
  assert.deepEqual(mock.map(a => a.type), ["search", "inspect", "read_reviews", "inspect", "read_reviews", "compare", "add_cart", "verify_cart", "prepare_checkout"]);
  const pick = mock.find(a => a.type === "add_cart");
  assert.equal(pick?.productId, "fits");
  assert.equal(pick?.variantId, "medium");
});
